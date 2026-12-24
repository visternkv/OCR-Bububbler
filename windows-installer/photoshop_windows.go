package main

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

type installation struct {
	executable string
	version    [4]uint32
}

func (p installation) root() string {
	return filepath.Dir(p.executable)
}

func photoshopAt(candidate string) (installation, error) {
	candidate = strings.Trim(strings.TrimSpace(candidate), "\"")
	if !strings.EqualFold(filepath.Base(candidate), "Photoshop.exe") {
		candidate = filepath.Join(candidate, "Photoshop.exe")
	}
	if !filepath.IsAbs(candidate) {
		return installation{}, fs.ErrNotExist
	}
	resolved, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return installation{}, err
	}
	version, err := fileVersion(resolved)
	if err != nil {
		return installation{}, err
	}
	if version[0] < minimumPhotoshopMajor {
		return installation{}, errors.New("Нужен Photoshop 2023 (24.0) или новее.")
	}
	return installation{executable: resolved, version: version}, nil
}

func installedPhotoshops() []installation {
	locations := registeredPhotoshopPaths()
	for _, env := range []string{"ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"} {
		if root := os.Getenv(env); root != "" {
			locations = append(locations, photoshopFolders(filepath.Join(root, "Adobe"))...)
		}
	}
	seen := make(map[string]bool)
	var apps []installation
	for _, location := range locations {
		candidate, err := photoshopAt(location)
		key := strings.ToLower(candidate.executable)
		if err != nil || seen[key] {
			continue
		}
		seen[key] = true
		apps = append(apps, candidate)
	}
	return apps
}

func newestPhotoshop(apps []installation) (installation, bool) {
	var newest installation
	for _, app := range apps {
		if newest.executable == "" || newer(app.version, newest.version) {
			newest = app
		}
	}
	return newest, newest.executable != ""
}

func newer(a, b [4]uint32) bool {
	for i, part := range a {
		if part != b[i] {
			return part > b[i]
		}
	}
	return false
}

func photoshopFolders(directory string) []string {
	var paths []string
	folders, err := os.ReadDir(directory)
	if err != nil {
		return paths
	}
	for _, entry := range folders {
		name := strings.ToLower(entry.Name())
		if entry.IsDir() && strings.HasPrefix(name, "adobe photoshop") && !strings.Contains(name, "elements") {
			paths = append(paths, filepath.Join(directory, entry.Name()))
		}
	}
	return paths
}

func registeredPhotoshopPaths() []string {
	var paths []string
	for _, hive := range []registry.Key{registry.LOCAL_MACHINE, registry.CURRENT_USER} {
		for _, view := range []uint32{registry.WOW64_64KEY, registry.WOW64_32KEY} {
			const appPaths = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\Photoshop.exe"
			if location := registryString(hive, appPaths, "", view); location != "" {
				paths = append(paths, location)
			}
			const adobeVersions = "SOFTWARE\\Adobe\\Photoshop"
			for _, version := range registryChildren(hive, adobeVersions, view) {
				location := registryString(hive, adobeVersions+"\\"+version, "ApplicationPath", view)
				if location != "" {
					paths = append(paths, location)
				}
			}
			const uninstall = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
			for _, entry := range registryChildren(hive, uninstall, view) {
				key := uninstall + "\\" + entry
				name := strings.ToLower(registryString(hive, key, "DisplayName", view))
				if !strings.HasPrefix(name, "adobe photoshop") || strings.Contains(name, "elements") {
					continue
				}
				if location := registryString(hive, key, "InstallLocation", view); location != "" {
					paths = append(paths, location)
				}
			}
		}
	}
	return paths
}

func registryChildren(hive registry.Key, path string, view uint32) []string {
	key, err := registry.OpenKey(hive, path, registry.ENUMERATE_SUB_KEYS|view)
	if err != nil {
		return nil
	}
	defer key.Close()
	children, _ := key.ReadSubKeyNames(-1)
	return children
}

func registryString(hive registry.Key, path, name string, view uint32) string {
	key, err := registry.OpenKey(hive, path, registry.QUERY_VALUE|view)
	if err != nil {
		return ""
	}
	defer key.Close()
	value, kind, err := key.GetStringValue(name)
	if err != nil {
		return ""
	}
	if kind == registry.EXPAND_SZ {
		expanded, err := registry.ExpandString(value)
		if err == nil {
			return expanded
		}
	}
	return value
}

var (
	versionDLL   = windows.NewLazySystemDLL("version.dll")
	versionSize  = versionDLL.NewProc("GetFileVersionInfoSizeW")
	versionRead  = versionDLL.NewProc("GetFileVersionInfoW")
	versionQuery = versionDLL.NewProc("VerQueryValueW")
)

func fileVersion(executable string) ([4]uint32, error) {
	var result [4]uint32
	path, err := windows.UTF16PtrFromString(executable)
	if err != nil {
		return result, err
	}
	var unused uint32
	size, _, callErr := versionSize.Call(uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&unused)))
	if size == 0 {
		return result, fmt.Errorf("Не удалось прочитать версию Photoshop: %w", callErr)
	}
	buffer := make([]byte, size)
	ok, _, callErr := versionRead.Call(uintptr(unsafe.Pointer(path)), 0, size, uintptr(unsafe.Pointer(&buffer[0])))
	if ok == 0 {
		return result, fmt.Errorf("Не удалось прочитать версию Photoshop: %w", callErr)
	}
	root, _ := windows.UTF16PtrFromString("\\")
	var versionInfo *[13]uint32
	var length uint32
	ok, _, callErr = versionQuery.Call(uintptr(unsafe.Pointer(&buffer[0])), uintptr(unsafe.Pointer(root)),
		uintptr(unsafe.Pointer(&versionInfo)), uintptr(unsafe.Pointer(&length)))
	if ok == 0 || versionInfo == nil || length < 52 || versionInfo[0] != 0xfeef04bd {
		return result, fmt.Errorf("Не удалось определить версию Photoshop: %w", callErr)
	}
	high, low := versionInfo[2], versionInfo[3]
	return [4]uint32{high >> 16, high & 0xffff, low >> 16, low & 0xffff}, nil
}

func photoshopRunning() (bool, error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return false, err
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{}
	entry.Size = uint32(unsafe.Sizeof(entry))
	err = windows.Process32First(snapshot, &entry)
	for err == nil {
		if strings.EqualFold(windows.UTF16ToString(entry.ExeFile[:]), "Photoshop.exe") {
			return true, nil
		}
		err = windows.Process32Next(snapshot, &entry)
	}
	if !errors.Is(err, windows.ERROR_NO_MORE_FILES) {
		return false, err
	}
	return false, nil
}

func applicationPluginFolder(app installation, folderName string) (string, error) {
	plugins := filepath.Join(app.root(), "Plug-ins")
	destination := filepath.Join(plugins, folderName)
	for _, path := range []string{plugins, destination} {
		name, err := windows.UTF16PtrFromString(path)
		if err != nil {
			return "", err
		}
		attributes, err := windows.GetFileAttributes(name)
		if err != nil && !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) && !errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
			return "", err
		}
		if err == nil && attributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return "", fmt.Errorf("Папка %s является ссылкой.", path)
		}
	}
	return destination, nil
}

func (p payload) installInApplication(app installation) error {
	destination, err := applicationPluginFolder(app, pluginName)
	if err != nil {
		return err
	}
	finish, err := p.installDirectory(destination)
	if err != nil {
		return err
	}
	if err := finish(true); err != nil {
		return &cleanupWarning{err}
	}
	return nil
}

func (p payload) removeOldApplicationCopy(app installation) error {
	destination, err := applicationPluginFolder(app, pluginName)
	if err != nil {
		return err
	}
	legacy, err := applicationPluginFolder(app, legacyPluginName)
	if err != nil {
		return err
	}
	return errors.Join(p.removeOldCopy(destination), p.removeOldCopy(legacy), p.removeRetiredCopies(filepath.Dir(destination)))
}
