package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

func writeFixture(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0644); err != nil {
		t.Fatal(err)
	}
}

func readFixture(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestDirectInstallAndRepeat(t *testing.T) {
	plugin, err := bundledPlugin()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	config := filepath.Join(root, "Пользователь", "AppData", "Roaming")
	uxp := filepath.Join(config, "Adobe", "UXP")
	registry := filepath.Join(uxp, "PluginsInfo", "v1", "PS.json")
	application := filepath.Join(root, "Adobe Photoshop 2025", "Plug-ins", pluginName)
	external := filepath.Join(uxp, "Plugins", "External", plugin.manifest.ID+"_"+plugin.manifest.Version)
	other := filepath.Join(uxp, "Plugins", "External", "other_3.4.1", "keep.txt")
	writeFixture(t, other, []byte("keep"))
	writeFixture(t, registry, []byte("{\"settings\":{\"unknown\":7},\"plugins\":[{\"pluginId\":\"other\",\"status\":\"disabled\",\"custom\":42}]}"))
	run := func() error {
		finish, err := plugin.installDirectory(application)
		if err != nil {
			return err
		}
		return finish(true)
	}
	for range 2 {
		if err := plugin.installForUser(config, run); err != nil {
			t.Fatal(err)
		}
	}
	for _, entry := range plugin.files {
		if entry.Name == "INSTALL.txt" {
			continue
		}
		left := readFixture(t, filepath.Join(application, filepath.FromSlash(entry.Name)))
		right := readFixture(t, filepath.Join(external, filepath.FromSlash(entry.Name)))
		if len(left) == 0 || !bytes.Equal(left, right) {
			t.Fatalf("Different payload copies: %s", entry.Name)
		}
	}
	var registryData struct {
		Settings struct{ Unknown int }
		Plugins  []struct {
			registration
			Custom int
		}
	}
	if err := json.Unmarshal(readFixture(t, registry), &registryData); err != nil {
		t.Fatal(err)
	}
	if registryData.Settings.Unknown != 7 || len(registryData.Plugins) != 2 {
		t.Fatalf("Incorrect registry: %+v", registryData)
	}
	first := registryData.Plugins[0]
	if first.PluginID != "other" || first.Status != "disabled" || first.Custom != 42 || string(readFixture(t, other)) != "keep" {
		t.Fatalf("Unrelated plugin was modified: %+v", first)
	}
	second := registryData.Plugins[1]
	if second.Path != "$localPlugins\\External\\"+plugin.manifest.ID+"_"+plugin.manifest.Version || second.Status != "enabled" ||
		second.HostMinVersion != "24.0.0" || second.Type != "uxp" || second.PluginID != plugin.manifest.ID {
		t.Fatalf("Incorrect Photoshop registration: %+v", second)
	}
}

func TestFailedApplicationCopyRestoresLocalInstall(t *testing.T) {
	plugin, err := bundledPlugin()
	if err != nil {
		t.Fatal(err)
	}
	config := t.TempDir()
	uxp := filepath.Join(config, "Adobe", "UXP")
	registry := filepath.Join(uxp, "PluginsInfo", "v1", "PS.json")
	oldRegistry := []byte("{ \"plugins\" : [{ \"pluginId\" : \"ai.ilin.manhwa.ocr\", \"status\" : \"disabled\" }] }\n")
	writeFixture(t, registry, oldRegistry)
	existing := filepath.Join(uxp, "Plugins", "External", plugin.manifest.ID+"_"+plugin.manifest.Version)
	writeFixture(t, filepath.Join(existing, "manifest.json"), []byte("{\"id\":\"ai.ilin.manhwa.ocr\"}"))
	marker := filepath.Join(existing, "existing-data.txt")
	writeFixture(t, marker, []byte("old files"))
	copyErr := errors.New("admin permission was declined")
	err = plugin.installForUser(config, func() error {
		_ = readFixture(t, filepath.Join(existing, "panel.js"))
		return copyErr
	})
	if !errors.Is(err, copyErr) {
		t.Fatalf("Unexpected install result: %v", err)
	}
	if !bytes.Equal(readFixture(t, registry), oldRegistry) || string(readFixture(t, marker)) != "old files" {
		t.Fatal("Could not restore previous installation")
	}
	if _, err := os.Stat(filepath.Join(existing, "panel.js")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("Partially installed panel remained after rollback")
	}
}

func TestUnreadableRegistryAndOccupiedFolderArePreserved(t *testing.T) {
	plugin, err := bundledPlugin()
	if err != nil {
		t.Fatal(err)
	}
	config := t.TempDir()
	registry := filepath.Join(config, "Adobe", "UXP", "PluginsInfo", "v1", "PS.json")
	data := []byte("{unrecognized registry}")
	writeFixture(t, registry, data)
	err = plugin.installForUser(config, func() error {
		t.Fatal("No application copy should occur")
		return nil
	})
	if err == nil || !bytes.Equal(readFixture(t, registry), data) {
		t.Fatal("Unknown registry contents were modified")
	}
	occupied := filepath.Join(config, "Plug-ins", pluginName)
	marker := filepath.Join(occupied, "unrelated.txt")
	writeFixture(t, marker, []byte("keep"))
	if _, err := plugin.installDirectory(occupied); err == nil {
		t.Fatal("Unrelated folder was accepted")
	}
	if string(readFixture(t, marker)) != "keep" {
		t.Fatal("Unrelated files were modified")
	}
}

func TestUpgradeRemovesOldVersionsAndBackupsOnlyAfterCommit(t *testing.T) {
	plugin, err := bundledPlugin()
	if err != nil {
		t.Fatal(err)
	}
	config := t.TempDir()
	base := filepath.Join(config, "Adobe", "UXP")
	plugins := filepath.Join(base, "Plugins")
	external := filepath.Join(plugins, "External")
	registry := filepath.Join(base, "PluginsInfo", "v1", "PS.json")
	id := plugin.manifest.ID
	legacy := filepath.Join(external, id+"_1.0.0")
	recent := filepath.Join(external, id+"_1.4.0")
	backup := filepath.Join(plugins, ".ilin-ocr-previous-1234")
	retired := filepath.Join(external, ".ilin-ocr-5678", "previous")
	var major, minor, patch int
	if _, err := fmt.Sscanf(plugin.manifest.Version, "%d.%d.%d", &major, &minor, &patch); err != nil {
		t.Fatal(err)
	}
	next := fmt.Sprintf("%d.%d.%d", major, minor, patch+1)
	newer := filepath.Join(external, id+"_"+next)
	foreign := filepath.Join(external, id+"_0.0.9")
	userData := filepath.Join(base, "PluginsStorage", "PHSP", "26", "External", id, "settings.json")
	addCopy := func(directory, owner, version string) {
		t.Helper()
		data, err := json.Marshal(manifest{ID: owner, Version: version})
		if err != nil {
			t.Fatal(err)
		}
		writeFixture(t, filepath.Join(directory, "manifest.json"), data)
		writeFixture(t, filepath.Join(directory, "panel.js"), []byte("panel"))
	}
	addCopy(legacy, id, "1.0.0")
	addCopy(recent, id, "1.4.0")
	addCopy(filepath.Join(backup, id+"_1.0.0"), id, "1.0.0")
	addCopy(retired, id, "1.0.0")
	addCopy(newer, id, next)
	addCopy(foreign, "other.plugin", "0.0.9")
	writeFixture(t, userData, []byte("my settings"))
	oldRegistry := []byte(`{"plugins":[{"pluginId":"ai.ilin.manhwa.ocr","name":"ILIN OCR","versionString":"1.5.1"}]}`)
	writeFixture(t, registry, oldRegistry)

	oldCopies := []string{legacy, recent, backup, filepath.Dir(retired)}
	rootErr := errors.New("copy failed")
	err = plugin.installForUser(config, func() error { return rootErr })
	if !errors.Is(err, rootErr) || !bytes.Equal(readFixture(t, registry), oldRegistry) {
		t.Fatalf("Upgrade rollback failed: %v", err)
	}
	for _, path := range oldCopies {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("Installation failure removed %s: %v", path, err)
		}
	}

	if err := plugin.installForUser(config, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	for _, path := range oldCopies {
		if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
			t.Fatalf("Obsolete directory remains %s: %v", path, err)
		}
	}
	for _, path := range []string{newer, foreign, filepath.Join(external, id+"_"+plugin.manifest.Version)} {
		if _, err := os.Stat(filepath.Join(path, "panel.js")); err != nil {
			t.Fatalf("Clean-up removed a directory outside its scope %s: %v", path, err)
		}
	}
	if string(readFixture(t, userData)) != "my settings" {
		t.Fatal("Clean-up changed the plugin's data")
	}
	state := readFixture(t, registry)
	var installed struct{ Plugins []registration }
	if err := json.Unmarshal(state, &installed); err != nil || len(installed.Plugins) != 1 ||
		installed.Plugins[0].Name != pluginName || installed.Plugins[0].Version != plugin.manifest.Version {
		t.Fatalf("Photoshop was not registered for the new build: %s", state)
	}
}
