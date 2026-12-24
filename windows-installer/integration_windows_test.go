package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows/registry"
)

func TestCompatibleVersions(t *testing.T) {
	fixtures := os.Getenv("ILIN_TEST_PHOTOSHOP_FIXTURES")
	if fixtures == "" {
		t.Skip("needs a clean Windows test environment with version fixtures")
	}
	root := t.TempDir()
	t.Setenv("ProgramW6432", root)
	t.Setenv("ProgramFiles", root)
	for _, v := range []int{23, 24, 25, 26, 27} {
		exe := filepath.Join(root, "Adobe", fmt.Sprintf("Adobe Photoshop %d", 1999+v), "Photoshop.exe")
		writeFixture(t, exe, readFixture(t, filepath.Join(fixtures, fmt.Sprintf("%d.exe", v))))
		app, err := photoshopAt(exe)
		if v < 24 {
			if err == nil {
				t.Fatalf("accepted Photoshop %d", v)
			}
			continue
		}
		if err != nil || int(app.version[0]) != v || needsWorker([]installation{app}) != (v < 26) {
			t.Fatalf("Photoshop %d: %+v %v", v, app, err)
		}
		apps := installedPhotoshops()
		got, ok := newestPhotoshop(apps)
		if !ok || len(apps) != v-23 || got != app || !needsWorker(apps) {
			t.Fatalf("unexpected installations: %+v", apps)
		}
		t.Logf("%d installations, newest %v, compatibility for 24/25 enabled", len(apps), got.version)
	}
}

func TestWorkerRegistration(t *testing.T) {
	if os.Getenv("ILIN_TEST_ISOLATED_REGISTRY") != "1" {
		t.Skip("requires disposable Windows profile")
	}
	if workerRegistered() || registryString(registry.CURRENT_USER, commandKey, "", registry.WOW64_64KEY) != "" {
		t.Fatal("expected clean profile")
	}
	path := filepath.Join(t.TempDir(), "Новая версия", workerName)
	writeFixture(t, path, []byte("fixture"))
	undo, err := registerWorker(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if undo != nil {
			_ = undo()
		}
	})
	if !workerRegistered() || registryString(registry.CURRENT_USER, commandKey, "", registry.WOW64_64KEY) != fmt.Sprintf("\"%s\" \"%%1\"", path) {
		t.Fatal("incorrect association")
	}
	if err := undo(); err != nil {
		t.Fatal(err)
	}
	undo = nil
	if workerRegistered() || registryString(registry.CURRENT_USER, commandKey, "", registry.WOW64_64KEY) != "" {
		t.Fatal("association rollback failed")
	}

	// A 24.x or 25.x profile already has the old worker registered.
	key, _, err := registry.CreateKey(registry.CURRENT_USER, commandKey, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		t.Fatal(err)
	}
	oldCommand := `"C:\External\ai.ilin.manhwa.ocr_1.5.1\ILIN-OCR-Worker.exe" "%1"`
	if err := key.SetStringValue("", oldCommand); err != nil {
		key.Close()
		t.Fatal(err)
	}
	key.Close()
	defer registry.DeleteKey(registry.CURRENT_USER, commandKey)
	revert, err := registerWorker(path)
	if err != nil {
		t.Fatal(err)
	}
	if registryString(registry.CURRENT_USER, commandKey, "", registry.WOW64_64KEY) != fmt.Sprintf(`"%s" "%%1"`, path) {
		t.Fatal("legacy worker command was not updated")
	}
	if err := revert(); err != nil || registryString(registry.CURRENT_USER, commandKey, "", registry.WOW64_64KEY) != oldCommand {
		t.Fatal("failed to restore legacy worker command")
	}
}

func TestWindowsDiscoveryAndInstall(t *testing.T) {
	fixtures := os.Getenv("ILIN_TEST_PHOTOSHOP_FIXTURES")
	if fixtures == "" {
		t.Skip("Set ILIN_TEST_PHOTOSHOP_FIXTURES to the directory containing the versioned test executables.")
	}
	root := t.TempDir()
	programFiles := filepath.Join(root, "Program Files")
	standard := filepath.Join(programFiles, "Adobe", "Adobe Photoshop 2025", "Photoshop.exe")
	custom := filepath.Join(root, "Мои приложения", "Adobe Photoshop 2026", "Photoshop.exe")
	writeFixture(t, standard, readFixture(t, filepath.Join(fixtures, "26.exe")))
	writeFixture(t, custom, readFixture(t, filepath.Join(fixtures, "27.exe")))
	t.Setenv("ProgramW6432", programFiles)
	t.Setenv("ProgramFiles", programFiles)

	app, found := newestPhotoshop(installedPhotoshops())
	if !found || app.executable != standard || app.version[0] != 26 {
		t.Fatalf("Standard folder discovery: %+v, %t", app, found)
	}

	const registrationPath = "SOFTWARE\\Adobe\\Photoshop\\ILIN-OCR-Setup-Test"
	key, _, err := registry.CreateKey(registry.CURRENT_USER, registrationPath, registry.SET_VALUE|registry.WOW64_64KEY)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = registry.DeleteKey(registry.CURRENT_USER, registrationPath) })
	if err := key.SetStringValue("ApplicationPath", filepath.Dir(custom)); err != nil {
		key.Close()
		t.Fatal(err)
	}
	key.Close()

	app, found = newestPhotoshop(installedPhotoshops())
	if !found || app.executable != custom || app.version != [4]uint32{27, 5, 1, 2} {
		t.Fatalf("Registered folder discovery: %+v, %t", app, found)
	}
	plugin, err := bundledPlugin()
	if err != nil {
		t.Fatal(err)
	}
	legacy := filepath.Join(filepath.Dir(standard), "Plug-ins", legacyPluginName)
	previous := filepath.Join(app.root(), "Plug-ins", legacyPluginName)
	writeFixture(t, filepath.Join(previous, "manifest.json"), []byte(`{"id":"ai.ilin.manhwa.ocr","name":"ILIN OCR","version":"1.5.1"}`))
	writeFixture(t, filepath.Join(legacy, "manifest.json"), []byte(`{"id":"ai.ilin.manhwa.ocr","version":"1.0.1"}`))
	writeFixture(t, filepath.Join(legacy, "panel.js"), []byte("old panel"))
	config := filepath.Join(root, "AppData", "Roaming")
	if err := plugin.installForUser(config, func() error { return plugin.installInApplication(app) }); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(app.root(), "Plug-ins", pluginName, "panel.js")); err != nil {
		t.Fatal(err)
	}
	if err := plugin.cleanOtherCopies(installedPhotoshops()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(legacy); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("The other Photoshop installation still has the old plugin: %v", err)
	}
	if _, err := os.Stat(previous); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("Renamed plugin was installed alongside the previous version: %v", err)
	}
	if _, err := os.Stat(filepath.Join(app.root(), "Plug-ins", pluginName, "manifest.json")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(config, "Adobe", "UXP", "PluginsInfo", "v1", "PS.json")); err != nil {
		t.Fatal(err)
	}
}
