// Package gdrive stores daily logs in the Obsidian shared Google Drive.
package gdrive

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"

	"golang.org/x/oauth2/google"
	"google.golang.org/api/drive/v3"
	"google.golang.org/api/googleapi"
	"google.golang.org/api/option"

	"github.com/deepakjois/apps.debugjois.dev/backend/dailylog"
)

const (
	folderMIMEType        = "application/vnd.google-apps.folder"
	sharedDriveName       = "obsidian"
	vaultFolderName       = "PersonalKnowledgeWiki"
	dailyFolderName       = "daily"
	attachmentsFolderName = "attachments"
)

// Store holds the Drive client and IDs needed to access daily notes and the
// images they embed.
type Store struct {
	service             *drive.Service
	driveID             string
	dailyFolderID       string
	attachmentsFolderID string
}

// New authenticates with Application Default Credentials and locates the daily-log folder.
func New(ctx context.Context) (*Store, error) {
	credentials, err := google.FindDefaultCredentials(ctx, drive.DriveScope)
	if err != nil {
		return nil, fmt.Errorf("google credentials not available: %w", err)
	}

	service, err := drive.NewService(ctx, option.WithCredentials(credentials))
	if err != nil {
		return nil, fmt.Errorf("create Drive service: %w", err)
	}

	driveList, err := service.Drives.List().Q(fmt.Sprintf(`name = "%s"`, sharedDriveName)).Context(ctx).Do()
	if err != nil {
		return nil, fmt.Errorf("list shared drives: %w", err)
	}
	if len(driveList.Drives) == 0 {
		return nil, fmt.Errorf("shared drive %q not found", sharedDriveName)
	}
	driveID := driveList.Drives[0].Id

	vaultFolderID, err := findFolder(ctx, service, driveID, driveID, vaultFolderName)
	if err != nil {
		return nil, fmt.Errorf("find vault folder: %w", err)
	}
	dailyFolderID, err := findFolder(ctx, service, driveID, vaultFolderID, dailyFolderName)
	if err != nil {
		return nil, fmt.Errorf("find daily folder: %w", err)
	}

	return &Store{service: service, driveID: driveID, dailyFolderID: dailyFolderID}, nil
}

// Load downloads a daily log by filename.
func (s *Store) Load(ctx context.Context, title string) ([]byte, bool, error) {
	fileID, found, err := s.findFile(ctx, title)
	if err != nil || !found {
		return nil, found, err
	}

	response, err := s.service.Files.Get(fileID).
		SupportsAllDrives(true).
		Context(ctx).
		Download()
	if err != nil {
		return nil, false, fmt.Errorf("download %s from Drive: %w", title, err)
	}
	defer func() { _ = response.Body.Close() }()

	contents, err := io.ReadAll(response.Body)
	if err != nil {
		return nil, false, fmt.Errorf("read %s content: %w", title, err)
	}

	return contents, true, nil
}

// Save replaces an existing daily log or creates it when absent.
func (s *Store) Save(ctx context.Context, title string, contents []byte) error {
	fileID, found, err := s.findFile(ctx, title)
	if err != nil {
		return err
	}

	if found {
		_, err = s.service.Files.Update(fileID, &drive.File{}).
			SupportsAllDrives(true).
			Media(bytes.NewReader(contents)).
			Context(ctx).
			Do()
		if err != nil {
			return fmt.Errorf("update %s on Drive: %w", title, err)
		}
		return nil
	}

	_, err = s.service.Files.Create(&drive.File{Name: title, Parents: []string{s.dailyFolderID}}).
		SupportsAllDrives(true).
		Media(bytes.NewReader(contents)).
		Context(ctx).
		Do()
	if err != nil {
		return fmt.Errorf("create %s on Drive: %w", title, err)
	}

	return nil
}

// FindAttachment looks up an image in the attachments folder beside the daily
// logs, where Obsidian saves the images pasted into them.
func (s *Store) FindAttachment(ctx context.Context, name string) (dailylog.Attachment, bool, error) {
	folderID, err := s.attachmentsFolder(ctx)
	if err != nil {
		return dailylog.Attachment{}, false, err
	}
	query := fmt.Sprintf(`%s in parents and name = %s and trashed = false`, driveString(folderID), driveString(name))
	result, err := s.service.Files.List().
		Q(query).
		Corpora("drive").
		DriveId(s.driveID).
		IncludeItemsFromAllDrives(true).
		SupportsAllDrives(true).
		Fields("files(id, name, mimeType, md5Checksum, size)").
		Context(ctx).
		Do()
	if err != nil {
		return dailylog.Attachment{}, false, fmt.Errorf("search Drive for attachment %s: %w", name, err)
	}
	if len(result.Files) == 0 {
		return dailylog.Attachment{}, false, nil
	}

	file := result.Files[0]
	return dailylog.Attachment{
		ID:       file.Id,
		Name:     file.Name,
		MIMEType: file.MimeType,
		MD5:      file.Md5Checksum,
		Size:     file.Size,
	}, true, nil
}

// OpenAttachment streams an attachment's contents.
func (s *Store) OpenAttachment(ctx context.Context, attachment dailylog.Attachment) (io.ReadCloser, error) {
	response, err := s.service.Files.Get(attachment.ID).
		SupportsAllDrives(true).
		Context(ctx).
		Download()
	if err != nil {
		return nil, fmt.Errorf("download attachment %s from Drive: %w", attachment.Name, err)
	}
	return response.Body, nil
}

// CreateAttachment adds an image to the attachments folder.
func (s *Store) CreateAttachment(ctx context.Context, name, mimeType string, body io.Reader) error {
	folderID, err := s.attachmentsFolder(ctx)
	if err != nil {
		return err
	}
	_, err = s.service.Files.Create(&drive.File{Name: name, MimeType: mimeType, Parents: []string{folderID}}).
		SupportsAllDrives(true).
		Media(body, googleapi.ContentType(mimeType)).
		Context(ctx).
		Do()
	if err != nil {
		return fmt.Errorf("create attachment %s on Drive: %w", name, err)
	}
	return nil
}

func (s *Store) attachmentsFolder(ctx context.Context) (string, error) {
	if s.attachmentsFolderID == "" {
		id, err := findFolder(ctx, s.service, s.driveID, s.dailyFolderID, attachmentsFolderName)
		if err != nil {
			return "", fmt.Errorf("find attachments folder: %w", err)
		}
		s.attachmentsFolderID = id
	}
	return s.attachmentsFolderID, nil
}

// driveString quotes a value for a Drive search query.
func driveString(value string) string {
	return "'" + strings.NewReplacer(`\`, `\\`, `'`, `\'`).Replace(value) + "'"
}

func findFolder(ctx context.Context, service *drive.Service, driveID, parentID, name string) (string, error) {
	query := fmt.Sprintf(`"%s" in parents and name = "%s" and mimeType = "%s" and trashed = false`, parentID, name, folderMIMEType)
	result, err := service.Files.List().
		Q(query).
		Corpora("drive").
		DriveId(driveID).
		IncludeItemsFromAllDrives(true).
		SupportsAllDrives(true).
		Fields("files(id)").
		Context(ctx).
		Do()
	if err != nil {
		return "", fmt.Errorf("query Drive for folder %q: %w", name, err)
	}
	if len(result.Files) == 0 {
		return "", fmt.Errorf("folder %q not found under parent %s", name, parentID)
	}

	return result.Files[0].Id, nil
}

func (s *Store) findFile(ctx context.Context, title string) (string, bool, error) {
	query := fmt.Sprintf(`"%s" in parents and name = "%s" and trashed = false`, s.dailyFolderID, title)
	result, err := s.service.Files.List().
		Q(query).
		Corpora("drive").
		DriveId(s.driveID).
		IncludeItemsFromAllDrives(true).
		SupportsAllDrives(true).
		Fields("files(id)").
		Context(ctx).
		Do()
	if err != nil {
		return "", false, fmt.Errorf("search Drive for %s: %w", title, err)
	}
	if len(result.Files) == 0 {
		return "", false, nil
	}

	return result.Files[0].Id, true, nil
}
