package main

import (
	"archive/zip"
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

const pluginName = "OCR-Bububbler"
const minimumPhotoshopMajor = 24
const workerName = pluginName + "-Worker.exe"

// Recognize installations made before the rename without changing UXP identity.
const legacyPluginName = "ILIN OCR"
const legacyWorkerName = "ILIN-OCR-Worker.exe"

//go:embed package.ccx
var bundledPackage []byte

type manifest struct {
	ID      string
	Name    string
	Version string
	Main    string
	Host    struct {
		App        string
		MinVersion string
	}
}

type payload struct {
	manifest manifest
	files    []*zip.File
}

func bundledPlugin() (payload, error) {
	archive, err := zip.NewReader(bytes.NewReader(bundledPackage), int64(len(bundledPackage)))
	if err != nil {
		return payload{}, err
	}
	data, err := fs.ReadFile(archive, "manifest.json")
	if err != nil {
		return payload{}, err
	}
	var plugin manifest
	if err := json.Unmarshal(data, &plugin); err != nil {
		return payload{}, err
	}
	if plugin.ID != "ai.ilin.manhwa.ocr" || plugin.Name != pluginName ||
		plugin.Host.App != "PS" || plugin.Host.MinVersion != fmt.Sprintf("%d.0.0", minimumPhotoshopMajor) ||
		!fs.ValidPath(plugin.Main) || strings.ContainsAny(plugin.Version, "\x00/\\:") ||
		plugin.Version == "" || plugin.Version == "." || plugin.Version == ".." {
		return payload{}, errors.New("Неверный манифест OCR-Bububbler.")
	}
	seen := make(map[string]bool)
	for _, file := range archive.File {
		key := strings.ToLower(file.Name)
		if !file.Mode().IsRegular() || !fs.ValidPath(file.Name) ||
			strings.ContainsAny(file.Name, "\x00\\:") || seen[key] {
			return payload{}, fmt.Errorf("Файл %s имеет недопустимый путь в пакете OCR-Bububbler.", file.Name)
		}
		seen[key] = true
	}
	if !seen[strings.ToLower(plugin.Main)] || !seen[strings.ToLower(workerName)] || !seen["worker.html"] || !seen["engine.js"] {
		return payload{}, errors.New("Панель OCR-Bububbler отсутствует в пакете.")
	}
	return payload{manifest: plugin, files: archive.File}, nil
}

func (p payload) extractTo(directory string) error {
	for _, entry := range p.files {
		if entry.Name == "INSTALL.txt" {
			continue
		}
		destination := filepath.Join(directory, filepath.FromSlash(entry.Name))
		if err := os.MkdirAll(filepath.Dir(destination), 0755); err != nil {
			return err
		}
		if err := extractFile(entry, destination); err != nil {
			return err
		}
	}
	return nil
}

func extractFile(entry *zip.File, destination string) error {
	source, err := entry.Open()
	if err != nil {
		return err
	}
	defer source.Close()
	target, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(target, source)
	return errors.Join(copyErr, target.Close())
}

func existingPlugin(directory, id string) (bool, error) {
	info, err := os.Lstat(directory)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("Путь %s уже занят.", directory)
	}
	data, err := os.ReadFile(filepath.Join(directory, "manifest.json"))
	var plugin manifest
	if err != nil || json.Unmarshal(data, &plugin) != nil || plugin.ID != id {
		return false, fmt.Errorf("В папке %s уже находятся другие файлы.", directory)
	}
	return true, nil
}

// Keep the old folder on the same volume until the caller commits the update.
func (p payload) installDirectory(directory string) (func(bool) error, error) {
	parent := filepath.Dir(directory)
	if err := os.MkdirAll(parent, 0755); err != nil {
		return nil, err
	}
	hadPlugin, err := existingPlugin(directory, p.manifest.ID)
	if err != nil {
		return nil, err
	}
	working, err := os.MkdirTemp(parent, ".ilin-ocr-")
	if err != nil {
		return nil, err
	}
	retainWorking := false
	defer func() {
		if !retainWorking {
			_ = os.RemoveAll(working)
		}
	}()
	next := filepath.Join(working, "new")
	previous := filepath.Join(working, "previous")
	if err := p.extractTo(next); err != nil {
		return nil, err
	}
	if hadPlugin {
		if err := os.Rename(directory, previous); err != nil {
			return nil, err
		}
	}
	if err := os.Rename(next, directory); err != nil {
		if hadPlugin {
			if restoreErr := os.Rename(previous, directory); restoreErr != nil {
				retainWorking = true
				return nil, errors.Join(err, fmt.Errorf("Копия прежней панели сохранена в %s: %w", previous, restoreErr))
			}
		}
		return nil, err
	}
	retainWorking = true

	return func(commit bool) error {
		if !commit {
			if err := os.Rename(directory, next); err != nil {
				return err
			}
			if hadPlugin {
				if err := os.Rename(previous, directory); err != nil {
					return fmt.Errorf("Копия прежней панели сохранена в %s: %w", previous, err)
				}
			}
		}
		return os.RemoveAll(working)
	}, nil
}
