package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/deepakjois/apps.debugjois.dev/backend/dailylog"
	"github.com/deepakjois/apps.debugjois.dev/backend/dailylog/gdrive"
	"github.com/deepakjois/apps.debugjois.dev/backend/dailylog/s3staging"
)

type postDailyLogRequest struct {
	Title    string `json:"title"`
	Contents string `json:"contents"`
}

type dailyLogResponse struct {
	Title    string `json:"title"`
	Contents string `json:"contents"`
}

type dailyLogImageRequest struct {
	Name        string `json:"name"`
	ContentType string `json:"content_type"`
	Size        int64  `json:"size"`
}

type dailyLogImageURLResponse struct {
	URL string `json:"url"`
}

type dailyLogImageResponse struct {
	Name string `json:"name"`
}

var newDailyLogStore = func(ctx context.Context) (dailylog.Store, error) { return gdrive.New(ctx) }
var newDailyLogImages = func(ctx context.Context) (*dailylog.Images, error) {
	staging, err := s3staging.New(ctx, os.Getenv("LOGGER_IMAGES_BUCKET"))
	if err != nil {
		return nil, err
	}
	store, err := gdrive.New(ctx)
	if err != nil {
		return nil, err
	}
	return dailylog.NewImages(store, staging), nil
}
var dailyLogNow = time.Now

func dailyLogLocation() *time.Location {
	location, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		return time.FixedZone("CET", 60*60)
	}
	return location
}

// The logger edits a log without its date heading, which these handlers
// remove on read and write back on save.
func handleGetDailyLog(ctx context.Context) (json.RawMessage, error) {
	store, err := newDailyLogStore(ctx)
	if err != nil {
		return nil, err
	}
	entry, err := dailylog.New(store, dailyLogLocation()).Read(ctx)
	if err != nil {
		return nil, err
	}
	body := dailylog.WithoutHeading(strings.TrimSuffix(entry.Title, ".md"), entry.Contents)
	return json.Marshal(dailyLogResponse{Title: entry.Title, Contents: base64.StdEncoding.EncodeToString(body)})
}

func handlePostDailyLog(ctx context.Context, title, encodedContents string) (json.RawMessage, error) {
	title = strings.TrimSpace(title)
	date := dailyLogNow().In(dailyLogLocation()).Format(time.DateOnly)
	if title != date+".md" {
		return nil, fmt.Errorf("title must match current date %s.md", date)
	}
	body, err := base64.StdEncoding.DecodeString(encodedContents)
	if err != nil {
		return nil, errors.New("contents must be valid base64")
	}
	contents := dailylog.WithHeading(date, body)
	store, err := newDailyLogStore(ctx)
	if err != nil {
		return nil, err
	}
	if err := store.Save(ctx, title, contents); err != nil {
		return nil, err
	}
	return json.Marshal(dailyLogResponse{Title: title, Contents: encodedContents})
}

// handleGetDailyLogImage returns a URL for the named image, or an empty URL
// when there is no such image.
func handleGetDailyLogImage(ctx context.Context, request dailyLogImageRequest) (json.RawMessage, error) {
	images, err := newDailyLogImages(ctx)
	if err != nil {
		return nil, err
	}
	url, _, err := images.DownloadURL(ctx, request.Name)
	if err != nil {
		return nil, err
	}
	return json.Marshal(dailyLogImageURLResponse{URL: url})
}

func handleCreateDailyLogImageUpload(ctx context.Context, request dailyLogImageRequest) (json.RawMessage, error) {
	images, err := newDailyLogImages(ctx)
	if err != nil {
		return nil, err
	}
	url, err := images.UploadURL(ctx, request.Name, request.ContentType, request.Size)
	if err != nil {
		return nil, err
	}
	return json.Marshal(dailyLogImageURLResponse{URL: url})
}

func handleSaveDailyLogImage(ctx context.Context, request dailyLogImageRequest) (json.RawMessage, error) {
	images, err := newDailyLogImages(ctx)
	if err != nil {
		return nil, err
	}
	if err := images.Save(ctx, request.Name); err != nil {
		return nil, err
	}
	return json.Marshal(dailyLogImageResponse{Name: request.Name})
}
