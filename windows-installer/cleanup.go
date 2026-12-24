package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type cleanupWarning struct{ error }

func olderVersion(candidate, current string) bool {
	oldParts, newParts := strings.Split(candidate, "."), strings.Split(current, ".")
	if len(oldParts) != 3 || len(newParts) != 3 {
		return false
	}
	comparison := 0
	for i, part := range oldParts {
		old, oldErr := strconv.ParseUint(part, 10, 32)
		new, newErr := strconv.ParseUint(newParts[i], 10, 32)
		if oldErr != nil || newErr != nil {
			return false
		}
		if comparison == 0 {
			switch {
			case old < new:
				comparison = -1
			case old > new:
				comparison = 1
			}
		}
	}
	return comparison < 0
}

func (p payload) removeOldCopy(directory string) error {
	info, err := os.Lstat(directory)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil
	}
	manifestPath := filepath.Join(directory, "manifest.json")
	info, err = os.Lstat(manifestPath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return nil
	}
	data, err := os.ReadFile(manifestPath)
	if err != nil {
		return err
	}
	var installed manifest
	if json.Unmarshal(data, &installed) != nil || installed.ID != p.manifest.ID ||
		!olderVersion(installed.Version, p.manifest.Version) {
		return nil
	}

	// Keep the manifest until the payload is gone, so another run can retry a partial deletion.
	entries, err := os.ReadDir(directory)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !strings.EqualFold(entry.Name(), "manifest.json") {
			if err := os.RemoveAll(filepath.Join(directory, entry.Name())); err != nil {
				return err
			}
		}
	}
	return os.RemoveAll(directory)
}

func readOptionalDirectory(path string) ([]os.DirEntry, error) {
	entries, err := os.ReadDir(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return entries, err
}

func (p payload) removeVersionedCopies(directory string) error {
	entries, err := readOptionalDirectory(directory)
	if err != nil {
		return err
	}
	var removalErrors []error
	for _, entry := range entries {
		name := strings.ToLower(entry.Name())
		if entry.IsDir() && (name == p.manifest.ID || strings.HasPrefix(name, p.manifest.ID+"_")) {
			if err := p.removeOldCopy(filepath.Join(directory, entry.Name())); err != nil {
				removalErrors = append(removalErrors, err)
			}
		}
	}
	return errors.Join(removalErrors...)
}

func (p payload) removeRetiredCopies(directory string) error {
	entries, err := readOptionalDirectory(directory)
	if err != nil {
		return err
	}
	var removalErrors []error
	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), ".ilin-ocr-") {
			continue
		}
		backup := filepath.Join(directory, entry.Name())
		var removeErr error
		if strings.HasPrefix(entry.Name(), ".ilin-ocr-previous-") {
			removeErr = p.removeVersionedCopies(backup)
		} else {
			if _, err := strconv.ParseUint(strings.TrimPrefix(entry.Name(), ".ilin-ocr-"), 10, 64); err != nil {
				continue
			}
			removeErr = errors.Join(p.removeOldCopy(filepath.Join(backup, "previous")), p.removeOldCopy(filepath.Join(backup, "new")))
		}
		if removeErr != nil {
			removalErrors = append(removalErrors, removeErr)
			continue
		}
		remaining, err := os.ReadDir(backup)
		if err == nil && len(remaining) == 0 {
			err = os.Remove(backup)
		}
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			removalErrors = append(removalErrors, err)
		}
	}
	return errors.Join(removalErrors...)
}

func (p payload) removeOldUserCopies(plugins string) error {
	external := filepath.Join(plugins, "External")
	err := errors.Join(p.removeVersionedCopies(external), p.removeRetiredCopies(plugins), p.removeRetiredCopies(external))
	if err != nil {
		return fmt.Errorf("Не удалось удалить предыдущие копии OCR-Bububbler из %s (%w).", plugins, err)
	}
	return nil
}
