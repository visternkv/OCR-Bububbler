// Photoshop 24 and 25 cannot load the local UXP webview. Use the system
// WebKit framework and the same restricted, file-based session as Windows.
package main

import (
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/ebitengine/purego"
	"github.com/ebitengine/purego/objc"
)

func init() { runtime.LockOSThread() }

var sel = objc.RegisterName

func class(name string) objc.ID   { return objc.ID(objc.GetClass(name)) }
func str(s string) objc.ID        { return class("NSString").Send(sel("stringWithUTF8String:"), s) }
func asString(s objc.ID) string   { return objc.Send[string](s, sel("UTF8String")) }
func fileURL(path string) objc.ID { return class("NSURL").Send(sel("fileURLWithPath:"), str(path)) }

type frame struct{ X, Y, W, H float64 }

var sessions = make(map[objc.ID]*session)
var idle time.Time
var root, config string

// Each marker gets its own WKWebView, including when multiple Photoshop
// versions are running. Only the bundled page is loaded, never the marker.
func openFile(self objc.ID, _ objc.SEL, app, path objc.ID) bool {
	s, err := openSession(asString(path), config)
	if err != nil {
		return false
	}
	cfg := class("WKWebViewConfiguration").Send(sel("new"))
	cfg.Send(sel("userContentController")).Send(sel("addScriptMessageHandler:name:"), self, str("ocr"))
	view := class("WKWebView").Send(sel("alloc")).Send(sel("initWithFrame:configuration:"), frame{0, 0, 16, 16}, cfg)
	cfg.Send(sel("release"))
	if view == 0 {
		s.cleanup()
		return false
	}
	sessions[view] = s
	s.post = func(message string) error {
		// session.send emits JSON with an allowlisted action and escaped data.
		view.Send(sel("evaluateJavaScript:completionHandler:"), str("window.ocrRequest("+message+")"), objc.ID(0))
		return nil
	}
	view.Send(sel("loadFileURL:allowingReadAccessToURL:"), fileURL(filepath.Join(root, "worker.html")), fileURL(root))
	return true
}

func message(_ objc.ID, _ objc.SEL, controller, msg objc.ID) {
	view := msg.Send(sel("webView"))
	s := sessions[view]
	if s == nil || msg.Send(sel("frameInfo")).Send(sel("isMainFrame")) == 0 {
		return
	}
	body := msg.Send(sel("body"))
	if body.Send(sel("isKindOfClass:"), class("NSString")) == 0 {
		return
	}
	if err := s.receive([]byte(asString(body))); err != nil {
		finish(view, s, err)
	}
}

func finish(view objc.ID, s *session, err error) {
	delete(sessions, view)
	if err != nil {
		s.fail("Не удалось запустить OCR. Закройте Photoshop, проверьте обновления Safari и повторите установку плагина.")
	}
	s.cleanup()
	view.Send(sel("stopLoading"))
	view.Send(sel("release"))
	idle = time.Now()
}
func tick(_ objc.ID, _ objc.SEL, timer objc.ID) {
	for view, s := range sessions {
		if ok, err := s.tick(); !ok || err != nil {
			finish(view, s, err)
		}
	}
	if len(sessions) == 0 && time.Since(idle) > 6*time.Second {
		class("NSApplication").Send(sel("sharedApplication")).Send(sel("terminate:"), objc.ID(0))
	}
}

func main() {
	for _, framework := range []string{"Cocoa", "WebKit"} {
		if _, err := purego.Dlopen("/System/Library/Frameworks/"+framework+".framework/"+framework, purego.RTLD_GLOBAL|purego.RTLD_LAZY); err != nil {
			return
		}
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	root = filepath.Clean(filepath.Join(filepath.Dir(exe), "../../.."))
	if _, err = os.Stat(filepath.Join(root, "worker.html")); err != nil {
		return
	}
	config, err = os.UserConfigDir()
	if err != nil {
		return
	}
	pool := class("NSAutoreleasePool").Send(sel("new"))
	defer pool.Send(sel("drain"))
	app := class("NSApplication").Send(sel("sharedApplication"))
	delegateClass, err := objc.RegisterClass("BububblerDelegate", objc.GetClass("NSObject"), nil, nil, []objc.MethodDef{
		{Cmd: sel("application:openFile:"), Fn: openFile},
		{Cmd: sel("userContentController:didReceiveScriptMessage:"), Fn: message},
		{Cmd: sel("tick:"), Fn: tick},
	})
	if err != nil {
		panic(err)
	}
	delegate := objc.ID(delegateClass).Send(sel("new"))
	app.Send(sel("setDelegate:"), delegate)
	idle = time.Now()
	class("NSTimer").Send(sel("scheduledTimerWithTimeInterval:target:selector:userInfo:repeats:"), 0.08, delegate, sel("tick:"), objc.ID(0), true)
	app.Send(sel("run"))
}
