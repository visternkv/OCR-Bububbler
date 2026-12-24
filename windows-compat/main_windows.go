package main

import (
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
)

const problem = "Не удалось запустить локальный модуль OCR. Проверьте установку Microsoft Edge WebView2 Runtime и повторите попытку."

func main() {
	runtime.LockOSThread()
	if len(os.Args) != 2 {
		return
	}
	base, err := os.UserConfigDir()
	if err != nil {
		return
	}
	s, err := openSession(os.Args[1], base)
	if err != nil {
		return
	}
	defer s.cleanup()
	if err := run(s); err != nil {
		s.fail(problem)
	}
}

func photoshopClosed() bool {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return false
	}
	defer windows.CloseHandle(snap)
	var p windows.ProcessEntry32
	p.Size = uint32(unsafe.Sizeof(p))
	for err = windows.Process32First(snap, &p); err == nil; err = windows.Process32Next(snap, &p) {
		if strings.EqualFold(windows.UTF16ToString(p.ExeFile[:]), "Photoshop.exe") {
			return false
		}
	}
	return errors.Is(err, windows.ERROR_NO_MORE_FILES)
}

// WebView2 needs an STA thread with a parent window and a Windows message pump.
// There is no listening socket, browser automation interface or background service.
func run(s *session) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	page := filepath.Join(filepath.Dir(exe), "worker.html")
	if _, err = os.Stat(page); err != nil {
		return err
	}
	local, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	user32 := windows.NewLazySystemDLL("user32.dll")
	class, _ := windows.UTF16PtrFromString("STATIC")
	hwnd, _, winErr := user32.NewProc("CreateWindowExW").Call(0, uintptr(unsafe.Pointer(class)), 0, 0x80000000, 0, 0, 64, 64, 0, 0, 0, 0)
	if hwnd == 0 {
		return winErr
	}
	defer user32.NewProc("DestroyWindow").Call(hwnd)
	view := edge.NewChromium()
	defer view.ShuttingDown()
	view.DataPath = filepath.Join(local, "ILIN OCR", "WebView2")
	view.SetGlobalPermission(edge.CoreWebView2PermissionStateDeny)
	// Embed pumps its own loop until the runtime is ready, even on startup failure.
	view.SetErrorCallback(func(err error) {
		if err == nil || errors.Is(err, windows.ERROR_IO_PENDING) {
			return
		}
		s.fail(problem)
		s.cleanup()
		os.Exit(1)
	})
	view.ProcessFailedCallback = func(*edge.ICoreWebView2, *edge.ICoreWebView2ProcessFailedEventArgs) {
		err = errors.New("WebView2 stopped")
	}
	view.MessageCallback = func(message string, _ *edge.ICoreWebView2, args *edge.ICoreWebView2WebMessageReceivedEventArgs) {
		raw, e := args.GetSource()
		if e != nil {
			return
		}
		u, e := url.Parse(raw)
		if e != nil || u.Scheme != "file" || u.Host != "" || !strings.EqualFold(filepath.FromSlash(strings.TrimPrefix(u.Path, "/")), page) {
			return
		}
		if e := s.receive([]byte(message)); e != nil {
			err = e
		}
	}
	view.Embed(hwnd)
	view.Resize()
	frame, e := view.GetController().GetCoreWebView2()
	if e != nil {
		return e
	}
	defer frame.Release()
	s.post = frame.PostWebMessageAsString
	pageURL := url.URL{Scheme: "file", Path: "/" + filepath.ToSlash(page)}
	view.Navigate(pageURL.String())
	const wmTimer = 0x0113
	const timerID = 37
	id, _, e := user32.NewProc("SetTimer").Call(hwnd, timerID, 65, 0)
	if id == 0 {
		return e
	}
	defer user32.NewProc("KillTimer").Call(hwnd, id)
	get := user32.NewProc("GetMessageW")
	translate := user32.NewProc("TranslateMessage")
	dispatch := user32.NewProc("DispatchMessageW")
	var msg struct {
		Window         uintptr
		Message        uint32
		WParam, LParam uintptr
		Time           uint32
		X, Y           int32
		Private        uint32
	}
	nextCheck := time.Now().Add(3 * time.Second)
	for err == nil {
		ret, _, e := get.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(ret) < 0 {
			return e
		}
		if ret == 0 {
			break
		}
		if msg.Window == hwnd && msg.Message == wmTimer && msg.WParam == id {
			if time.Now().After(nextCheck) {
				if photoshopClosed() {
					break
				}
				nextCheck = time.Now().Add(3 * time.Second)
			}
			if keep, e := s.tick(); !keep || e != nil {
				return e
			}
		} else {
			translate.Call(uintptr(unsafe.Pointer(&msg)))
			dispatch.Call(uintptr(unsafe.Pointer(&msg)))
		}
	}
	runtime.KeepAlive(view)
	return err
}
