// Package s3staging stages daily-log images in a private S3 bucket that
// browsers reach through presigned URLs.
package s3staging

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/smithy-go"

	"github.com/deepakjois/apps.debugjois.dev/backend/dailylog"
)

const (
	getExpiry = time.Hour
	putExpiry = 15 * time.Minute
)

// Staging stores objects in one bucket.
type Staging struct {
	client  *s3.Client
	presign *s3.PresignClient
	bucket  string
}

// New creates the staging for bucket using ambient AWS credentials.
func New(ctx context.Context, bucket string) (*Staging, error) {
	if bucket == "" {
		return nil, errors.New("LOGGER_IMAGES_BUCKET must be set")
	}
	cfg, err := config.LoadDefaultConfig(ctx)
	if err != nil {
		return nil, fmt.Errorf("load AWS config for image staging: %w", err)
	}
	// Otherwise a presigned PUT carries the checksum of an empty body, and S3
	// rejects the browser's upload.
	client := s3.NewFromConfig(cfg, func(o *s3.Options) {
		o.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
	})
	return &Staging{client: client, presign: s3.NewPresignClient(client), bucket: bucket}, nil
}

// Stat reports an object's type and MD5. The MD5 is the ETag, which holds for
// an object uploaded in one PUT without KMS encryption, as browser uploads
// are.
func (s *Staging) Stat(ctx context.Context, key string) (dailylog.StagedObject, bool, error) {
	head, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &s.bucket, Key: &key})
	if err != nil {
		var apiErr smithy.APIError
		if errors.As(err, &apiErr) && apiErr.ErrorCode() == "NotFound" {
			return dailylog.StagedObject{}, false, nil
		}
		return dailylog.StagedObject{}, false, fmt.Errorf("stat s3://%s/%s: %w", s.bucket, key, err)
	}
	return dailylog.StagedObject{
		MIMEType: aws.ToString(head.ContentType),
		MD5:      strings.Trim(aws.ToString(head.ETag), `"`),
	}, true, nil
}

// Put streams size bytes of body into an object.
func (s *Staging) Put(ctx context.Context, key, mimeType string, size int64, body io.Reader) error {
	_, err := s.client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:        &s.bucket,
		Key:           &key,
		Body:          body,
		ContentLength: &size,
		ContentType:   &mimeType,
	})
	if err != nil {
		return fmt.Errorf("put s3://%s/%s: %w", s.bucket, key, err)
	}
	return nil
}

// Open streams an object.
func (s *Staging) Open(ctx context.Context, key string) (io.ReadCloser, error) {
	object, err := s.client.GetObject(ctx, &s3.GetObjectInput{Bucket: &s.bucket, Key: &key})
	if err != nil {
		return nil, fmt.Errorf("get s3://%s/%s: %w", s.bucket, key, err)
	}
	return object.Body, nil
}

// Delete removes an object.
func (s *Staging) Delete(ctx context.Context, key string) error {
	if _, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: &s.bucket, Key: &key}); err != nil {
		return fmt.Errorf("delete s3://%s/%s: %w", s.bucket, key, err)
	}
	return nil
}

// PresignGet returns a URL that downloads an object for an hour.
func (s *Staging) PresignGet(ctx context.Context, key string) (string, error) {
	request, err := s.presign.PresignGetObject(ctx,
		&s3.GetObjectInput{Bucket: &s.bucket, Key: &key},
		s3.WithPresignExpires(getExpiry))
	if err != nil {
		return "", fmt.Errorf("presign GET s3://%s/%s: %w", s.bucket, key, err)
	}
	return request.URL, nil
}

// PresignPut returns a URL that accepts one upload of exactly size bytes of
// mimeType for 15 minutes.
func (s *Staging) PresignPut(ctx context.Context, key, mimeType string, size int64) (string, error) {
	request, err := s.presign.PresignPutObject(ctx,
		&s3.PutObjectInput{Bucket: &s.bucket, Key: &key, ContentType: &mimeType, ContentLength: &size},
		s3.WithPresignExpires(putExpiry))
	if err != nil {
		return "", fmt.Errorf("presign PUT s3://%s/%s: %w", s.bucket, key, err)
	}
	return request.URL, nil
}
