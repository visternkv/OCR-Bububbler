package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	copyToPhotoshop = "--copy-to-photoshop"
	cleanPhotoshop  = "--remove-old-photoshop-copies"
	cleanupExit     = 2
	warningIcon     = 0x30
	okCancel        = 1
	retryCancel     = 5
	errorIcon       = 0x10
	infoIcon        = 0x40
	okButton        = 1
	retryButton     = 4
)

var (
	messageBox     = windows.NewLazySystemDLL("user32.dll").NewProc("MessageBoxW")
	openFileDialog = windows.NewLazySystemDLL("comdlg32.dll").NewProc("GetOpenFileNameW")
	shellExecute   = windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW")
	canceled       = errors.New("Установка отменена.")
)

func main() {
	runtime.LockOSThread()
	plugin, err := bundledPlugin()
	if err == nil && len(os.Args) >= 3 {
		switch os.Args[1] {
		case copyToPhotoshop:
			app, copyErr := photoshopAt(os.Args[2])
			if copyErr == nil {
				copyErr = plugin.installInApplication(app)
			}
			var cleanup *cleanupWarning
			if errors.As(copyErr, &cleanup) {
				os.Exit(cleanupExit)
			}
			if copyErr != nil {
				show("Не удалось установить OCR-Bububbler в папку Photoshop.\n\n"+copyErr.Error(), errorIcon)
				os.Exit(1)
			}
			return
		case cleanPhotoshop:
			if err := plugin.cleanApplicationPaths(os.Args[2:]); err != nil {
				show("Не удалось удалить некоторые старые копии OCR-Bububbler.\n\n"+err.Error(), warningIcon)
				os.Exit(1)
			}
			return
		}
	}
	if err == nil {
		err = runInstaller(plugin)
	}
	if err == canceled {
		return
	}
	if err != nil {
		show("Установка OCR-Bububbler не завершилась.\n\n"+err.Error(), errorIcon)
		os.Exit(1)
	}
}

func runInstaller(plugin payload) error {
	lockName, _ := windows.UTF16PtrFromString("Local\\ILIN-OCR-DirectSetup")
	lock, err := windows.CreateMutex(nil, false, lockName)
	if err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return err
	}
	defer windows.CloseHandle(lock)
	result, err := windows.WaitForSingleObject(lock, 0)
	if err != nil {
		return err
	}
	if result != windows.WAIT_OBJECT_0 && result != windows.WAIT_ABANDONED {
		return errors.New("Мастер установки OCR-Bububbler уже открыт.")
	}
	defer windows.ReleaseMutex(lock)

	apps := installedPhotoshops()
	app, found := newestPhotoshop(apps)
	if !found {
		var err error
		app, err = choosePhotoshop()
		if err != nil {
			return err
		}
		apps = append(apps, app)
	}
	compat := needsWorker(apps) || workerRegistered()
	prompt := fmt.Sprintf("Найден Photoshop %d.%d.%d.\n%s\n\nУстановить OCR-Bububbler в «Plug-ins\\OCR-Bububbler» и добавить панель в Photoshop?",
		app.version[0], app.version[1], app.version[2], app.root())
	if compat {
		prompt += "\n\nДля Photoshop 24 и 25 мастер зарегистрирует .ilinocr для текущего пользователя. Локальный модуль использует Microsoft Edge WebView2."
	}
	if show(prompt, okCancel|infoIcon) != okButton {
		return canceled
	}
	if err := waitForPhotoshopToClose(); err != nil {
		return err
	}
	configFolder, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	err = plugin.installForUser(configFolder, func() error {
		var undo func() error
		if compat {
			worker := filepath.Join(configFolder, "Adobe", "UXP", "Plugins", "External",
				plugin.manifest.ID+"_"+plugin.manifest.Version, workerName)
			var regErr error
			undo, regErr = registerWorker(worker)
			if regErr != nil {
				return regErr
			}
		}
		err := plugin.installInApplication(app)
		if errors.Is(err, fs.ErrPermission) {
			err = elevateApplicationOperation(copyToPhotoshop, app.executable)
		}
		var warning *cleanupWarning
		if err != nil && undo != nil && !errors.As(err, &warning) {
			return errors.Join(err, undo())
		}
		return err
	})
	var installedWithWarning *cleanupWarning
	if err != nil && !errors.As(err, &installedWithWarning) {
		return err
	}
	cleanupErr := errors.Join(err, plugin.cleanOtherCopies(apps))
	if cleanupErr != nil {
		show("OCR-Bububbler установлен. Для удаления оставшихся старых копий повторите установку.\n\n"+cleanupErr.Error(), warningIcon)
	} else {
		show("OCR-Bububbler установлен.\n\nЗапустите Photoshop и откройте «Плагины → OCR-Bububbler».", infoIcon)
	}
	return nil
}

func (p payload) cleanOtherCopies(apps []installation) error {
	var privileged []string
	var result error
	for _, app := range apps {
		err := p.removeOldApplicationCopy(app)
		if errors.Is(err, fs.ErrPermission) {
			privileged = append(privileged, app.executable)
		} else if err != nil {
			result = errors.Join(result, err)
		}
	}
	if len(privileged) > 0 {
		result = errors.Join(result, elevateApplicationOperation(cleanPhotoshop, privileged...))
	}
	return result
}

func (p payload) cleanApplicationPaths(paths []string) error {
	var result error
	for _, path := range paths {
		app, err := photoshopAt(path)
		if err == nil {
			err = p.removeOldApplicationCopy(app)
		}
		if err != nil {
			result = errors.Join(result, err)
		}
	}
	return result
}

func waitForPhotoshopToClose() error {
	for {
		running, err := photoshopRunning()
		if err != nil || !running {
			return err
		}
		if show("Сохраните открытые документы, закройте Photoshop и нажмите «Повторить».", retryCancel|infoIcon) != retryButton {
			return canceled
		}
	}
}

func choosePhotoshop() (installation, error) {
	message := "Не найден Photoshop 2023 (24.0) или новее. Укажите Photoshop.exe в папке приложения."
	for show(message, okCancel|infoIcon) == okButton {
		executable := pickExecutable()
		if executable == "" {
			break
		}
		if app, err := photoshopAt(executable); err == nil {
			return app, nil
		}
		message = "Не удалось подтвердить версию Photoshop. Укажите Photoshop.exe версии 24.0 или новее."
	}
	return installation{}, canceled
}

func show(text string, style uint32) uintptr {
	content, _ := windows.UTF16PtrFromString(text)
	title, _ := windows.UTF16PtrFromString("Установка OCR-Bububbler")
	id, _, _ := messageBox.Call(0, uintptr(unsafe.Pointer(content)), uintptr(unsafe.Pointer(title)), uintptr(style))
	return id
}

// OPENFILENAMEW from the Windows common file dialog API.
type openFilename struct {
	size                   uint32
	owner, instance        uintptr
	filter, customFilter   *uint16
	customMax, filterIndex uint32
	file                   *uint16
	maxFile                uint32
	fileTitle              *uint16
	maxFileTitle           uint32
	initialFolder, title   *uint16
	flags                  uint32
	fileOffset, extension  uint16
	defaultExtension       *uint16
	customData, hook       uintptr
	template               *uint16
	reserved               uintptr
	reservedFlags, flagsEx uint32
}

func pickExecutable() string {
	buffer := make([]uint16, 32768)
	filter := utf16.Encode([]rune("Adobe Photoshop\x00Photoshop.exe\x00\x00"))
	title, _ := windows.UTF16PtrFromString("Выберите Photoshop.exe")
	dialog := openFilename{
		file: &buffer[0], maxFile: uint32(len(buffer)), filter: &filter[0], filterIndex: 1, title: title,
		flags: 0x02000000 | 0x00080000 | 0x00001000 | 0x00000800 | 0x00000008,
	}
	dialog.size = uint32(unsafe.Sizeof(dialog))
	success, _, _ := openFileDialog.Call(uintptr(unsafe.Pointer(&dialog)))
	if success == 0 {
		return ""
	}
	return windows.UTF16ToString(buffer)
}

// SHELLEXECUTEINFOW retains the elevated instance's process handle.
type shellExecuteInfo struct {
	size, mask             uint32
	window                 uintptr
	verb, file, parameters *uint16
	directory              *uint16
	show                   int32
	instance, idList       uintptr
	class                  *uint16
	classKey               uintptr
	hotKey                 uint32
	icon                   uintptr
	process                windows.Handle
}

func elevateApplicationOperation(operation string, paths ...string) error {
	setupExe, err := os.Executable()
	if err != nil {
		return err
	}
	application, _ := windows.UTF16PtrFromString(setupExe)
	arguments := []string{operation}
	for _, path := range paths {
		arguments = append(arguments, syscall.EscapeArg(path))
	}
	parameters, _ := windows.UTF16PtrFromString(strings.Join(arguments, " "))
	runAs, _ := windows.UTF16PtrFromString("runas")
	request := shellExecuteInfo{
		mask: 0x40 | 0x100, verb: runAs, file: application, parameters: parameters, show: 1,
	}
	request.size = uint32(unsafe.Sizeof(request))
	ok, _, err := shellExecute.Call(uintptr(unsafe.Pointer(&request)))
	if ok == 0 {
		if errors.Is(err, windows.ERROR_CANCELLED) {
			return canceled
		}
		return fmt.Errorf("Не удалось получить доступ к папке Photoshop: %w", err)
	}
	if request.process == 0 {
		return errors.New("Не удалось получить результат распаковки в папку Photoshop.")
	}
	defer windows.CloseHandle(request.process)
	if _, err := windows.WaitForSingleObject(request.process, windows.INFINITE); err != nil {
		return err
	}
	var code uint32
	if err := windows.GetExitCodeProcess(request.process, &code); err != nil {
		return err
	}
	if code == cleanupExit && operation == copyToPhotoshop {
		return &cleanupWarning{errors.New("Остались временные файлы предыдущей версии в папке Photoshop.")}
	}
	if code != 0 {
		return errors.New("Не удалось завершить операцию в папке Photoshop.")
	}
	return nil
}
