package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsmiddleware "github.com/aws/aws-sdk-go-v2/aws/middleware"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/feature/s3/manager"
	awslambda "github.com/aws/aws-sdk-go-v2/service/lambda"
	"github.com/aws/aws-sdk-go-v2/service/lambda/types"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/deepakjois/apps.debugjois.dev/backend/podscriber"
	"github.com/deepakjois/apps.debugjois.dev/backend/podscriber/deepgram"
	"github.com/deepakjois/apps.debugjois.dev/backend/podscriber/resolvers"
	"github.com/deepakjois/apps.debugjois.dev/backend/podscriber/resolvers/miniflux"
	"github.com/deepakjois/apps.debugjois.dev/backend/podscriber/resolvers/podcastaddict"
	"github.com/deepakjois/apps.debugjois.dev/backend/podscriber/s3publisher"
	"github.com/deepakjois/apps.debugjois.dev/backend/podscriber/starred"
	"github.com/deepakjois/apps.debugjois.dev/backend/transcripts"
)

type podcastPayload struct {
	Source  podcastSource  `json:"source"`
	Podcast podcastSeries  `json:"podcast"`
	Episode podcastEpisode `json:"episode"`
}

type podcastSource struct {
	Type       podscriber.SourceType `json:"type,omitempty"`
	Input      string                `json:"input"`
	ShareTitle string                `json:"share_title,omitempty"`
	EpisodeURL string                `json:"episode_url"`
}

type podcastSeries struct {
	Title string `json:"title"`
	URL   string `json:"url,omitempty"`
}

type podcastEpisode struct {
	Title           string `json:"title"`
	PublishedAt     string `json:"published_at,omitempty"`
	PublishedDate   string `json:"published_date,omitempty"`
	Duration        string `json:"duration,omitempty"`
	AudioURL        string `json:"audio_url,omitempty"`
	DescriptionHTML string `json:"description_html"`
}

type queuePodcastTranscriptionRequest struct {
	Text         string `json:"text"`
	SkipExisting bool   `json:"skip_existing"`
}

type queueMinifluxStarredRequest struct {
	DryRun bool `json:"dry_run"`
}

type processPodcastTranscriptionRequest struct {
	Action  string         `json:"action"`
	Podcast podcastPayload `json:"podcast"`
}

type queuedResponse struct {
	Podcast               podcastPayload `json:"podcast"`
	TranscriptionLambdaID string         `json:"transcription_lambda_id,omitempty"`
	ExistingTranscript    string         `json:"existing_transcript,omitempty"`
}

type transcriptResponse struct {
	Podcast  podcastPayload  `json:"podcast"`
	Deepgram json.RawMessage `json:"deepgram"`
}

type publishCompletedTranscriptionRequest struct {
	Action        string                         `json:"action"`
	Transcription podscriber.TranscriptionResult `json:"transcription"`
}

type setTranscriptStateRequest struct {
	Location string `json:"location"`
	State    string `json:"state"`
}

// A missing state must not decode to the zero ItemState, which would unarchive.
var transcriptStates = map[string]transcripts.ItemState{
	"active":   transcripts.Active,
	"archived": transcripts.Archived,
	"deleted":  transcripts.Deleted,
}

type completedTranscriptPublisher interface {
	Publish(context.Context, podscriber.TranscriptionResult) error
}

var (
	deepgramKey       = cachedSecret{env: "DEEPGRAM_API_KEY_PARAMETER"}
	minifluxToken     = cachedSecret{env: "MINIFLUX_API_TOKEN_PARAMETER"}
	extractPodcast    = extractQueueSource
	newMinifluxClient = func(ctx context.Context) (*miniflux.Client, error) {
		token, err := minifluxToken.read(ctx)
		if err != nil {
			return nil, err
		}
		return miniflux.New(miniflux.Config{BaseURL: os.Getenv(miniflux.BaseURLEnv), Token: token})
	}
	invokePodcastWorker = invokeSelfForPodcastTranscription
	unstarMinifluxEntry = func(ctx context.Context, entryURL string) error {
		client, err := newMinifluxClient(ctx)
		if err != nil {
			return err
		}
		_, err = client.UnstarEntryURL(ctx, entryURL)
		return err
	}
	transcriptExists = func(ctx context.Context, key string) (bool, error) {
		client, err := newTranscriptS3Client(ctx)
		if err != nil {
			return false, err
		}
		return transcripts.ObjectExists(ctx, client, transcripts.BucketName, key)
	}
	newSelfQueueDispatcher = func(ctx context.Context) (starred.Dispatcher, error) {
		functionName := strings.TrimSpace(os.Getenv("AWS_LAMBDA_FUNCTION_NAME"))
		if functionName == "" {
			return nil, errors.New("AWS_LAMBDA_FUNCTION_NAME must be set in Lambda")
		}
		cfg, err := config.LoadDefaultConfig(ctx)
		if err != nil {
			return nil, fmt.Errorf("load AWS config for Lambda invoke: %w", err)
		}
		return starred.LambdaDispatcher(awslambda.NewFromConfig(cfg), functionName), nil
	}
	transcribePodcast = func(ctx context.Context, input podscriber.TranscriptionInput) (podscriber.TranscriptionResult, error) {
		key, err := deepgramKey.read(ctx)
		if err != nil {
			return podscriber.TranscriptionResult{}, err
		}
		client, err := deepgram.New(key)
		if err != nil {
			return podscriber.TranscriptionResult{}, err
		}
		return client.Transcribe(ctx, input)
	}
	persistPodcastTranscript = persistTranscript
	newCompletedPublisher    = func(ctx context.Context) (completedTranscriptPublisher, error) {
		return s3publisher.New(ctx)
	}
	newTranscriptS3Client = func(ctx context.Context) (transcripts.DeleteClient, error) {
		cfg, err := config.LoadDefaultConfig(ctx)
		if err != nil {
			return nil, fmt.Errorf("load AWS config for transcript upload: %w", err)
		}
		region, err := manager.GetBucketRegion(ctx, s3.NewFromConfig(cfg), transcripts.BucketName)
		if err != nil {
			return nil, fmt.Errorf("resolve transcript bucket region for %q: %w", transcripts.BucketName, err)
		}
		cfg.Region = region
		return s3.NewFromConfig(cfg), nil
	}
)

func handlePublishCompletedTranscription(ctx context.Context, result podscriber.TranscriptionResult) (json.RawMessage, error) {
	if err := result.Validate(); err != nil {
		return nil, fmt.Errorf("validate completed transcription: %w", err)
	}
	publisher, err := newCompletedPublisher(ctx)
	if err != nil {
		return nil, err
	}
	if err := publisher.Publish(ctx, result); err != nil {
		return nil, err
	}
	return json.Marshal(map[string]bool{"ok": true})
}

var errUnsupportedQueueSource = errors.New("unsupported Lambda transcription source: only Podcast Addict and Miniflux entry URLs are supported")

func extractQueueSource(ctx context.Context, text string) (podscriber.TranscriptionInput, error) {
	extractors := []resolvers.Extractor{podcastaddict.New(nil)}
	client, minifluxErr := newMinifluxClient(ctx)
	if minifluxErr == nil {
		extractors = append(extractors, miniflux.NewExtractor(client))
	}
	input, err := resolvers.New(extractors...).Resolve(ctx, text)
	if errors.Is(err, resolvers.ErrUnsupportedSource) {
		if minifluxErr != nil {
			return podscriber.TranscriptionInput{}, fmt.Errorf("%w (Miniflux unavailable: %w)", errUnsupportedQueueSource, minifluxErr)
		}
		return podscriber.TranscriptionInput{}, errUnsupportedQueueSource
	}
	return input, err
}

func handleQueuePodcastTranscription(ctx context.Context, request queuePodcastTranscriptionRequest) (json.RawMessage, error) {
	text := strings.TrimSpace(request.Text)
	if text == "" {
		return nil, errors.New("text parameter is required")
	}
	input, err := extractPodcast(ctx, text)
	if err != nil {
		return nil, err
	}
	podcast := podcastFromInput(input)
	if request.SkipExisting {
		key, err := transcriptObjectKey(actionProcessPodcastTranscription, podcast)
		if err != nil {
			return nil, err
		}
		exists, err := transcriptExists(ctx, key)
		if err != nil {
			return nil, err
		}
		if exists {
			return json.Marshal(queuedResponse{Podcast: podcast, ExistingTranscript: transcripts.LocationPrefix + path.Base(key)})
		}
	}
	id, err := invokePodcastWorker(ctx, podcast)
	if err != nil {
		return nil, err
	}
	return json.Marshal(queuedResponse{Podcast: podcast, TranscriptionLambdaID: id})
}

func handleQueueMinifluxStarred(ctx context.Context, request queueMinifluxStarredRequest) (json.RawMessage, error) {
	client, err := newMinifluxClient(ctx)
	if err != nil {
		return nil, err
	}
	var dispatch starred.Dispatcher
	if !request.DryRun {
		if dispatch, err = newSelfQueueDispatcher(ctx); err != nil {
			return nil, err
		}
	}
	report, err := starred.Queue(ctx, client, dispatch)
	if err != nil {
		return nil, err
	}
	for _, entry := range report.Entries {
		if entry.Status == starred.StatusFailed {
			log.Printf("queue Miniflux entry %d (%s) failed: %s", entry.EntryID, entry.URL, entry.Error)
		}
	}
	return json.Marshal(report)
}

func handleProcessPodcastTranscription(ctx context.Context, request processPodcastTranscriptionRequest) (json.RawMessage, error) {
	if strings.TrimSpace(request.Podcast.Episode.AudioURL) == "" {
		return nil, errors.New("podcast episode audio URL is missing")
	}
	result, err := transcribePodcast(ctx, request.Podcast.transcriptionInput())
	if err != nil {
		return nil, err
	}
	publishedPodcast := request.Podcast
	if publishedPodcast.Source.Type == "" {
		publishedPodcast.Source.Type = podscriber.SourceTypePodcastAddict
	}
	body, err := json.Marshal(transcriptResponse{Podcast: publishedPodcast, Deepgram: result.Transcript.Raw})
	if err != nil {
		return nil, fmt.Errorf("marshal transcript result: %w", err)
	}
	if err := persistPodcastTranscript(ctx, request.Action, request.Podcast, body); err != nil {
		return nil, err
	}
	if publishedPodcast.Source.Type == podscriber.SourceTypeMiniflux {
		// The transcript is already published, so an unstar failure is only
		// logged. Failing would make AWS retry and transcribe the episode again.
		if err := unstarMinifluxEntry(ctx, request.Podcast.Source.Input); err != nil {
			log.Printf("unstar transcribed Miniflux entry %s: %v", request.Podcast.Source.Input, err)
		}
	}
	return body, nil
}

func podcastFromInput(input podscriber.TranscriptionInput) podcastPayload {
	metadata := input.Metadata
	shareTitle, _ := metadata.Extra["share_title"].(string)
	duration := s3publisher.DurationDisplay(metadata)
	publishedAt, _ := metadata.Extra["published_at_raw"].(string)
	if publishedAt == "" && metadata.PublishedAt != nil {
		publishedAt = metadata.PublishedAt.Format(time.RFC3339Nano)
	}
	podcast := podcastPayload{
		Source: podcastSource{Type: input.Source.Type, Input: input.Source.Input, ShareTitle: shareTitle, EpisodeURL: input.Source.URL},
		Episode: podcastEpisode{Title: metadata.Title, PublishedAt: publishedAt, PublishedDate: metadata.PublishedDate,
			Duration: duration, AudioURL: input.Media.URL, DescriptionHTML: metadata.DescriptionHTML},
	}
	if metadata.Series != nil {
		podcast.Podcast = podcastSeries{Title: metadata.Series.Title, URL: metadata.Series.URL}
	}
	return podcast
}

func (p podcastPayload) transcriptionInput() podscriber.TranscriptionInput {
	sourceURL := p.Source.EpisodeURL
	if strings.TrimSpace(sourceURL) == "" {
		sourceURL = p.Episode.AudioURL
	}
	input := p.Source.Input
	if strings.TrimSpace(input) == "" {
		input = sourceURL
	}
	sourceType := p.Source.Type
	if sourceType == "" {
		sourceType = podscriber.SourceTypePodcastAddict
	}
	return podscriber.TranscriptionInput{
		SchemaVersion: podscriber.SchemaVersion,
		Source:        podscriber.Source{Type: sourceType, Input: input, URL: sourceURL},
		Media:         podscriber.Media{Type: podscriber.MediaTypeRemoteURL, URL: p.Episode.AudioURL},
		Metadata: podscriber.Metadata{Title: p.Episode.Title, DescriptionHTML: p.Episode.DescriptionHTML,
			PublishedDate: p.Episode.PublishedDate, Series: &podscriber.Series{Title: p.Podcast.Title, URL: p.Podcast.URL}},
	}
}

type lambdaInvoker interface {
	Invoke(context.Context, *awslambda.InvokeInput, ...func(*awslambda.Options)) (*awslambda.InvokeOutput, error)
}

func invokeSelfForPodcastTranscription(ctx context.Context, podcast podcastPayload) (string, error) {
	functionName := strings.TrimSpace(os.Getenv("AWS_LAMBDA_FUNCTION_NAME"))
	if functionName == "" {
		return "", errors.New("AWS_LAMBDA_FUNCTION_NAME must be set in Lambda")
	}
	cfg, err := config.LoadDefaultConfig(ctx)
	if err != nil {
		return "", fmt.Errorf("load AWS config for Lambda invoke: %w", err)
	}
	return invokeWorker(ctx, awslambda.NewFromConfig(cfg), functionName, podcast)
}

func invokeWorker(ctx context.Context, client lambdaInvoker, functionName string, podcast podcastPayload) (string, error) {
	payload, err := json.Marshal(processPodcastTranscriptionRequest{Action: actionProcessPodcastTranscription, Podcast: podcast})
	if err != nil {
		return "", fmt.Errorf("marshal transcription payload: %w", err)
	}
	output, err := client.Invoke(ctx, &awslambda.InvokeInput{
		FunctionName: &functionName, InvocationType: types.InvocationTypeEvent, Payload: payload,
	})
	if err != nil {
		return "", fmt.Errorf("invoke Lambda for transcription: %w", err)
	}
	id, ok := awsmiddleware.GetRequestIDMetadata(output.ResultMetadata)
	if !ok || strings.TrimSpace(id) == "" {
		return "", errors.New("invoke Lambda for transcription: missing request ID")
	}
	return id, nil
}

var transcriptSlugPattern = regexp.MustCompile(`[^a-z0-9]+`)

func transcriptObjectKey(action string, podcast podcastPayload) (string, error) {
	payload, err := json.Marshal(struct {
		Action  string         `json:"action"`
		Podcast podcastPayload `json:"podcast"`
	}{action, podcast})
	if err != nil {
		return "", fmt.Errorf("marshal transcript payload hash input: %w", err)
	}
	slugPart := func(s string) string {
		return strings.Trim(transcriptSlugPattern.ReplaceAllString(strings.ToLower(strings.TrimSpace(s)), "-"), "-")
	}
	var parts []string
	for _, title := range []string{podcast.Podcast.Title, podcast.Episode.Title} {
		if part := slugPart(title); part != "" {
			parts = append(parts, part)
		}
	}
	if len(parts) == 0 {
		for _, candidate := range []string{podcast.Source.ShareTitle, podcast.Source.EpisodeURL, podcast.Source.Input} {
			if part := slugPart(candidate); part != "" {
				parts = append(parts, part)
				break
			}
		}
	}
	slug := strings.Join(parts, "--")
	if len(slug) > 120 {
		slug = strings.Trim(slug[:120], "-")
	}
	if slug == "" {
		slug = "podcast-transcript"
	}
	return fmt.Sprintf("%s%s--%x.json", transcripts.ObjectPrefix, slug, sha256.Sum256(payload)), nil
}

func persistTranscript(ctx context.Context, action string, podcast podcastPayload, body []byte) error {
	key, err := transcriptObjectKey(action, podcast)
	if err != nil {
		return err
	}
	client, err := newTranscriptS3Client(ctx)
	if err != nil {
		return err
	}
	_, err = client.PutObject(ctx, &s3.PutObjectInput{
		Bucket: aws.String(transcripts.BucketName), Key: aws.String(key),
		Body: bytes.NewReader(body), ContentType: aws.String("application/json"),
	})
	if err != nil {
		return fmt.Errorf("write transcript to s3://%s/%s: %w", transcripts.BucketName, key, err)
	}
	_, err = transcripts.RefreshIndex(ctx, client, transcripts.BucketName)
	return err
}

func handleSetTranscriptState(ctx context.Context, request setTranscriptStateRequest) (json.RawMessage, error) {
	state, ok := transcriptStates[request.State]
	if !ok {
		return nil, fmt.Errorf("state must be active, archived, or deleted, not %q", request.State)
	}
	client, err := newTranscriptS3Client(ctx)
	if err != nil {
		return nil, err
	}
	index, err := transcripts.SetItemState(ctx, client, transcripts.BucketName, strings.TrimSpace(request.Location), state)
	if err != nil {
		return nil, err
	}
	return transcripts.MarshalIndex(index)
}
