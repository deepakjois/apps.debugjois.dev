package dailylog

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"io"
	"strings"
	"testing"
)

type fakeAttachments struct {
	files   map[string][]byte
	types   map[string]string
	opens   int
	creates int
}

func (f *fakeAttachments) FindAttachment(_ context.Context, name string) (Attachment, bool, error) {
	contents, ok := f.files[name]
	if !ok {
		return Attachment{}, false, nil
	}
	return Attachment{ID: "id-" + name, Name: name, MIMEType: f.types[name], MD5: md5Hex(contents), Size: int64(len(contents))}, true, nil
}

func (f *fakeAttachments) OpenAttachment(_ context.Context, attachment Attachment) (io.ReadCloser, error) {
	f.opens++
	return io.NopCloser(bytes.NewReader(f.files[attachment.Name])), nil
}

func (f *fakeAttachments) CreateAttachment(_ context.Context, name, mimeType string, body io.Reader) error {
	contents, err := io.ReadAll(body)
	f.files[name], f.types[name] = contents, mimeType
	f.creates++
	return err
}

type fakeStaging struct {
	objects map[string][]byte
	types   map[string]string
}

func (f *fakeStaging) Stat(_ context.Context, key string) (StagedObject, bool, error) {
	contents, ok := f.objects[key]
	return StagedObject{MIMEType: f.types[key], MD5: md5Hex(contents)}, ok, nil
}

func (f *fakeStaging) Put(_ context.Context, key, mimeType string, size int64, body io.Reader) error {
	contents, err := io.ReadAll(io.LimitReader(body, size))
	f.objects[key], f.types[key] = contents, mimeType
	return err
}

func (f *fakeStaging) Open(_ context.Context, key string) (io.ReadCloser, error) {
	return io.NopCloser(bytes.NewReader(f.objects[key])), nil
}

func (f *fakeStaging) Delete(_ context.Context, key string) error {
	delete(f.objects, key)
	return nil
}

func (f *fakeStaging) PresignGet(_ context.Context, key string) (string, error) {
	return "https://staging.test/" + key, nil
}

func (f *fakeStaging) PresignPut(_ context.Context, key, mimeType string, size int64) (string, error) {
	return "https://staging.test/" + key + "?type=" + mimeType, nil
}

func md5Hex(contents []byte) string {
	sum := md5.Sum(contents)
	return hex.EncodeToString(sum[:])
}

func newFakes() (*fakeAttachments, *fakeStaging, *Images) {
	attachments := &fakeAttachments{files: map[string][]byte{}, types: map[string]string{}}
	staging := &fakeStaging{objects: map[string][]byte{}, types: map[string]string{}}
	return attachments, staging, NewImages(attachments, staging)
}

func TestDownloadURLCopiesEachVersionOnce(t *testing.T) {
	attachments, staging, images := newFakes()
	name := "CleanShot 2026-12-19 at 18.09.16.png"
	attachments.files[name], attachments.types[name] = []byte("v1"), "image/png"

	for range 2 {
		url, found, err := images.DownloadURL(context.Background(), name)
		if err != nil || !found || url != "https://staging.test/images/"+md5Hex([]byte("v1"))+"/"+name {
			t.Fatalf("url=%q found=%v err=%v", url, found, err)
		}
	}
	if attachments.opens != 1 {
		t.Fatalf("downloaded from Drive %d times, want once", attachments.opens)
	}

	attachments.files[name] = []byte("v2")
	url, _, err := images.DownloadURL(context.Background(), name)
	if err != nil || !strings.Contains(url, md5Hex([]byte("v2"))) || attachments.opens != 2 {
		t.Fatalf("edited image served %q after %d downloads: %v", url, attachments.opens, err)
	}
	if got := staging.types["images/"+md5Hex([]byte("v2"))+"/"+name]; got != "image/png" {
		t.Fatalf("staged type = %q", got)
	}

	url, found, err := images.DownloadURL(context.Background(), "missing.png")
	if err != nil || found || url != "" {
		t.Fatalf("missing image: url=%q found=%v err=%v", url, found, err)
	}
}

func TestSaveStoresTheUploadOnce(t *testing.T) {
	attachments, staging, images := newFakes()
	ctx := context.Background()
	name := "Pasted image 20261222101500.png"

	if err := images.Save(ctx, name); err == nil {
		t.Fatal("saved an image that was never uploaded")
	}
	staging.objects["uploads/"+name], staging.types["uploads/"+name] = []byte("pixels"), "image/png"
	if err := images.Save(ctx, name); err != nil {
		t.Fatal(err)
	}
	if string(attachments.files[name]) != "pixels" || attachments.types[name] != "image/png" {
		t.Fatalf("stored %q as %q", attachments.files[name], attachments.types[name])
	}
	if _, left := staging.objects["uploads/"+name]; left {
		t.Fatal("upload left in staging")
	}
	if err := images.Save(ctx, name); err != nil || attachments.creates != 1 {
		t.Fatalf("retry: err=%v creates=%d", err, attachments.creates)
	}

	// The same bytes again, as when a save succeeded but its reply was lost.
	staging.objects["uploads/"+name] = []byte("pixels")
	if err := images.Save(ctx, name); err != nil || attachments.creates != 1 {
		t.Fatalf("repeat upload: err=%v creates=%d", err, attachments.creates)
	}

	staging.objects["uploads/"+name] = []byte("other pixels")
	if err := images.Save(ctx, name); err == nil || string(attachments.files[name]) != "pixels" {
		t.Fatalf("replaced a different image: err=%v contents=%q", err, attachments.files[name])
	}
}

func TestUploadURLValidatesTheImage(t *testing.T) {
	_, _, images := newFakes()
	ctx := context.Background()
	url, err := images.UploadURL(ctx, "Pasted image 20261222101500.jpg", "image/jpeg", 12)
	if err != nil || url != "https://staging.test/uploads/Pasted image 20261222101500.jpg?type=image/jpeg" {
		t.Fatalf("url=%q err=%v", url, err)
	}
	for _, tc := range []struct {
		mimeType string
		size     int64
	}{{"text/html", 12}, {"image/png", 0}, {"image/png", MaxImageSize + 1}} {
		if _, err := images.UploadURL(ctx, "a.png", tc.mimeType, tc.size); err == nil {
			t.Errorf("accepted %s of %d bytes", tc.mimeType, tc.size)
		}
	}
}

func TestValidateImageName(t *testing.T) {
	for _, name := range []string{"Pasted image 20250530193211.png", "CleanShot 2026-06-21 at 09.09.13@2x 1.png", "photo.JPG", "it's.webp"} {
		if err := ValidateImageName(name); err != nil {
			t.Errorf("rejected %q: %v", name, err)
		}
	}
	for _, name := range []string{"", "../x.png", "a/b.png", `a\b.png`, ".png", "note.md", "x.png]]", "x.png|300", "x\n.png", "noextension"} {
		if err := ValidateImageName(name); err == nil {
			t.Errorf("accepted %q", name)
		}
	}
}
