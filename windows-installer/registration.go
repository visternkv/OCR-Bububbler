package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

type registration struct {
	HostMinVersion string `json:"hostMinVersion"`
	Name           string `json:"name"`
	Path           string `json:"path"`
	PluginID       string `json:"pluginId"`
	Status         string `json:"status"`
	Type           string `json:"type"`
	Version        string `json:"versionString"`
}

func withRegistration(data []byte, existed bool, record registration) ([]byte, error) {
	registry := make(map[string]json.RawMessage)
	if existed {
		if err := json.Unmarshal(data, &registry); err != nil || registry == nil {
			return nil, errors.New("Не удалось прочитать настройки UXP Photoshop (PS.json).")
		}
	}
	var plugins []json.RawMessage
	if input, ok := registry["plugins"]; ok {
		if err := json.Unmarshal(input, &plugins); err != nil {
			return nil, errors.New("Список плагинов в PS.json имеет неизвестный формат.")
		}
	}
	kept := make([]json.RawMessage, 0, len(plugins)+1)
	entry, err := json.Marshal(record)
	if err != nil {
		return nil, err
	}
	replaced := false
	for _, raw := range plugins {
		var current struct {
			ID string `json:"pluginId"`
		}
		if err := json.Unmarshal(raw, &current); err == nil && current.ID == record.PluginID {
			if !replaced {
				kept = append(kept, entry)
				replaced = true
			}
		} else {
			kept = append(kept, raw)
		}
	}
	if !replaced {
		kept = append(kept, entry)
	}
	registry["plugins"], err = json.Marshal(kept)
	if err != nil {
		return nil, err
	}
	output, err := json.MarshalIndent(registry, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(output, '\n'), nil
}

func readRegistration(path string) ([]byte, bool, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return data, true, nil
}

func writeRegistration(path string, data []byte) error {
	folder := filepath.Dir(path)
	if err := os.MkdirAll(folder, 0755); err != nil {
		return err
	}
	file, err := os.CreateTemp(folder, ".ilin-ocr-*.json")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(data)
	if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func (p payload) installForUser(configFolder string, installInPhotoshop func() error) error {
	base := filepath.Join(configFolder, "Adobe", "UXP")
	folderName := p.manifest.ID + "_" + p.manifest.Version
	external := filepath.Join(base, "Plugins", "External")
	localDirectory := filepath.Join(external, folderName)
	registryPath := filepath.Join(base, "PluginsInfo", "v1", "PS.json")
	previous, existed, err := readRegistration(registryPath)
	if err != nil {
		return err
	}
	record := registration{
		HostMinVersion: p.manifest.Host.MinVersion,
		Name:           p.manifest.Name,
		Path:           "$localPlugins\\External\\" + folderName,
		PluginID:       p.manifest.ID,
		Status:         "enabled",
		Type:           "uxp",
		Version:        p.manifest.Version,
	}
	updated, err := withRegistration(bytes.TrimPrefix(previous, []byte{0xef, 0xbb, 0xbf}), existed, record)
	if err != nil {
		return err
	}
	finish, err := p.installDirectory(localDirectory)
	if err != nil {
		return err
	}
	if err := checkRegistration(registryPath, previous, existed); err != nil {
		return errors.Join(err, finish(false))
	}
	changed := !existed || !bytes.Equal(previous, updated)
	if changed {
		if err := writeRegistration(registryPath, updated); err != nil {
			return errors.Join(err, finish(false))
		}
	}

	applicationErr := installInPhotoshop()
	var applicationWarning *cleanupWarning
	if applicationErr != nil && !errors.As(applicationErr, &applicationWarning) {
		if changed {
			if restoreErr := restoreRegistration(registryPath, updated, previous, existed); restoreErr != nil {
				return errors.Join(applicationErr, restoreErr, finish(true))
			}
		}
		return errors.Join(applicationErr, finish(false))
	}
	if cleanupErr := errors.Join(applicationErr, finish(true), p.removeOldUserCopies(filepath.Dir(external))); cleanupErr != nil {
		return &cleanupWarning{cleanupErr}
	}
	return nil
}

func checkRegistration(path string, expected []byte, existed bool) error {
	current, present, err := readRegistration(path)
	if err != nil {
		return err
	}
	if present != existed || !bytes.Equal(current, expected) {
		return errors.New("Настройки UXP изменились во время установки. Закройте Photoshop и запустите мастер снова.")
	}
	return nil
}

func restoreRegistration(path string, installed, previous []byte, existed bool) error {
	if err := checkRegistration(path, installed, true); err != nil {
		return fmt.Errorf("Не удалось восстановить настройки UXP: %w", err)
	}
	if existed {
		return writeRegistration(path, previous)
	}
	return os.Remove(path)
}
