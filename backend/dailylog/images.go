package dailylog

import (
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"
	"unicode"
	"unicode/utf8"
)

// MaxImageSize is the largest image an upload may stage.
const MaxImageSize = 100 << 20

// The image types Obsidian embeds with ![[name]].
var imageExtensions = map[string]bool{
	".avif": true, ".bmp": true, ".gif": true, ".jpeg": true,
	".jpg": true, ".png": true, ".svg": true, ".webp": true,
}

// Attachment is an image stored beside the daily logs, which embed it as
// ![[Name]].
type Attachment struct {
	ID       string
	Name     string
	MIMEType string
	MD5      string
	Size     int64
}

// AttachmentStore keeps the images that daily logs embed.
type AttachmentStore interface {
	FindAttachment(ctx context.Context, name string) (Attachment, bool, error)
	OpenAttachment(ctx context.Context, attachment Attachment) (io.ReadCloser, error)
	CreateAttachment(ctx context.Context, name, mimeType string, body io.Reader) error
}

// StagedObject describes an object in Staging.
type StagedObject struct {
	MIMEType string
	MD5      string
}

// Staging holds images on their way between a browser and the
// AttachmentStore, through URLs the browser can use directly. Lambda payload
// limits rule out passing the bytes through the backend's invocations.
type Staging interface {
	Stat(ctx context.Context, key string) (StagedObject, bool, error)
	Put(ctx context.Context, key, mimeType string, size int64, body io.Reader) error
	Open(ctx context.Context, key string) (io.ReadCloser, error)
	Delete(ctx context.Context, key string) error
	PresignGet(ctx context.Context, key string) (string, error)
	PresignPut(ctx context.Context, key, mimeType string, size int64) (string, error)
}

// Images moves daily-log images between the AttachmentStore and Staging.
type Images struct {
	attachments AttachmentStore
	staging     Staging
}

// NewImages creates the image operations for the daily logs.
func NewImages(attachments AttachmentStore, staging Staging) *Images {
	return &Images{attachments: attachments, staging: staging}
}

// DownloadURL returns a URL that serves the named image, copying it into
// Staging first unless an identical copy is already there. found is false when
// no image has that name.
func (im *Images) DownloadURL(ctx context.Context, name string) (url string, found bool, err error) {
	if err := ValidateImageName(name); err != nil {
		return "", false, err
	}
	attachment, found, err := im.attachments.FindAttachment(ctx, name)
	if err != nil || !found {
		return "", false, err
	}
	if attachment.MD5 == "" {
		return "", false, fmt.Errorf("image %q has no checksum", name)
	}

	// Keyed by content, so an edited image never serves a stale copy.
	key := "images/" + attachment.MD5 + "/" + name
	_, staged, err := im.staging.Stat(ctx, key)
	if err != nil {
		return "", false, err
	}
	if !staged {
		body, err := im.attachments.OpenAttachment(ctx, attachment)
		if err != nil {
			return "", false, err
		}
		defer func() { _ = body.Close() }()
		if err := im.staging.Put(ctx, key, attachment.MIMEType, attachment.Size, body); err != nil {
			return "", false, err
		}
	}

	url, err = im.staging.PresignGet(ctx, key)
	return url, err == nil, err
}

// UploadURL returns a URL that accepts one PUT of the named image, which Save
// then stores.
func (im *Images) UploadURL(ctx context.Context, name, mimeType string, size int64) (string, error) {
	if err := ValidateImageName(name); err != nil {
		return "", err
	}
	if !strings.HasPrefix(mimeType, "image/") {
		return "", fmt.Errorf("content type must be an image type, not %q", mimeType)
	}
	if size <= 0 || size > MaxImageSize {
		return "", fmt.Errorf("image size must be between 1 and %d bytes", MaxImageSize)
	}
	return im.staging.PresignPut(ctx, uploadKey(name), mimeType, size)
}

// Save stores the image uploaded through UploadURL under its name, and never
// replaces a different image of that name. Calling it again after it succeeded
// succeeds.
func (im *Images) Save(ctx context.Context, name string) error {
	if err := ValidateImageName(name); err != nil {
		return err
	}
	key := uploadKey(name)
	upload, uploaded, err := im.staging.Stat(ctx, key)
	if err != nil {
		return err
	}
	existing, exists, err := im.attachments.FindAttachment(ctx, name)
	if err != nil {
		return err
	}

	switch {
	case exists && !uploaded:
		return nil
	case exists && existing.MD5 == upload.MD5:
		return im.staging.Delete(ctx, key)
	case exists:
		return fmt.Errorf("an image named %q already exists", name)
	case !uploaded:
		return fmt.Errorf("no upload found for image %q", name)
	}

	body, err := im.staging.Open(ctx, key)
	if err != nil {
		return err
	}
	defer func() { _ = body.Close() }()
	if err := im.attachments.CreateAttachment(ctx, name, upload.MIMEType, body); err != nil {
		return err
	}
	return im.staging.Delete(ctx, key)
}

// ValidateImageName accepts a plain file name with an image extension, the
// form Obsidian writes inside ![[…]].
func ValidateImageName(name string) error {
	switch {
	case name == "" || len(name) > 255 || !utf8.ValidString(name):
		return errors.New("image name must be 1 to 255 bytes of UTF-8")
	case strings.HasPrefix(name, ".") || strings.ContainsAny(name, `/\[]|#^`) || strings.ContainsFunc(name, unicode.IsControl):
		return fmt.Errorf("image name %q is not a plain file name", name)
	case !imageExtensions[strings.ToLower(path.Ext(name))]:
		return fmt.Errorf("image name %q needs an image extension", name)
	}
	return nil
}

func uploadKey(name string) string { return "uploads/" + name }
