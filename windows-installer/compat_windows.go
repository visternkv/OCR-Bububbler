package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const fileClass = "ILIN.OCR.Session"
const extensionKey = `Software\Classes\.ilinocr`
const commandKey = `Software\Classes\ILIN.OCR.Session\shell\open\command`

func needsWorker(apps []installation) bool {
	for _, app := range apps {
		if app.version[0] >= minimumPhotoshopMajor && app.version[0] < 26 {
			return true
		}
	}
	return false
}

func workerRegistered() bool {
	return registryString(registry.CURRENT_USER, extensionKey, "", registry.WOW64_64KEY) == fileClass
}
func notifyAssociation() {
	notify := windows.NewLazySystemDLL("shell32.dll").NewProc("SHChangeNotify")
	if notify.Find() == nil {
		notify.Call(0x08000000, 0, 0, 0)
	}
}

// The handler is only for a local ILIN job marker. Never claim an existing
// foreign association or change system-wide defaults.
func registerWorker(exe string) (func() error, error) {
	if !filepath.IsAbs(exe) || filepath.Base(exe) != workerName {
		return nil, errors.New("Неверный путь к модулю OCR-Bububbler.")
	}
	if _, err := os.Stat(exe); err != nil {
		return nil, err
	}
	var rollback []func() error
	undo := func() error {
		var err error
		for i := len(rollback) - 1; i >= 0; i-- {
			err = errors.Join(err, rollback[i]())
		}
		notifyAssociation()
		return err
	}
	command := fmt.Sprintf(`"%s" "%%1"`, exe)
	put := func(path, value string) error {
		const access = registry.QUERY_VALUE | registry.SET_VALUE | registry.WOW64_64KEY
		k, existed, err := registry.CreateKey(registry.CURRENT_USER, path, access)
		if err != nil {
			return err
		}
		defer k.Close()
		old, _, err := k.GetStringValue("")
		missing := errors.Is(err, registry.ErrNotExist)
		if err != nil && !missing {
			return err
		}
		if old == value {
			return nil
		}
		isWorker := func(name string) bool {
			return strings.HasSuffix(strings.ToLower(old), strings.ToLower(`\`+name+`" "%1"`))
		}
		if old != "" && (path == extensionKey || (!isWorker(workerName) && !isWorker(legacyWorkerName))) {
			return errors.New("Тип файла .ilinocr уже занят. Связь с другой программой сохранена.")
		}
		if err := k.SetStringValue("", value); err != nil {
			return err
		}
		rollback = append(rollback, func() error {
			k, err := registry.OpenKey(registry.CURRENT_USER, path, access)
			if err != nil {
				return err
			}
			defer k.Close()
			current, _, err := k.GetStringValue("")
			if err != nil || current != value {
				return err
			}
			if !missing {
				return k.SetStringValue("", old)
			}
			if err := k.DeleteValue(""); err != nil {
				return err
			}
			if !existed {
				info, err := k.Stat()
				if err == nil && info.SubKeyCount == 0 && info.ValueCount == 0 {
					return registry.DeleteKey(registry.CURRENT_USER, path)
				}
			}
			return nil
		})
		return nil
	}
	if err := put(commandKey, command); err != nil {
		return nil, err
	}
	if err := put(extensionKey, fileClass); err != nil {
		return nil, errors.Join(err, undo())
	}
	notifyAssociation()
	return undo, nil
}
