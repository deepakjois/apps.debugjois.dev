package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"

	"github.com/aws/aws-lambda-go/events"
	"github.com/aws/aws-lambda-go/lambda"
)

const (
	actionHealthCheck                 = "health-check"
	actionGetDailyLog                 = "get-daily-log"
	actionPostDailyLog                = "post-daily-log"
	actionGetDailyLogImage            = "get-daily-log-image"
	actionCreateDailyLogImageUpload   = "create-daily-log-image-upload"
	actionSaveDailyLogImage           = "save-daily-log-image"
	actionQueuePodcastTranscription   = "queue-podcast-transcription"
	actionProcessPodcastTranscription = "process-podcast-transcription"
	actionPublishCompletedTranscript  = "publish-completed-transcription"
	actionQueueMinifluxStarred        = "queue-miniflux-starred"
	actionSetTranscriptState          = "set-transcript-state"
)

type directRequest struct {
	Action string `json:"action"`
}

type eventType int

const (
	eventTypeAPIGateway eventType = iota
	eventTypeScheduled
	eventTypeDirect
)

type eventProbe struct {
	RequestContext *struct {
		HTTP *struct{} `json:"http"`
	} `json:"requestContext"`
	Source     string `json:"source"`
	DetailType string `json:"detail-type"`
}

func main() {
	lambda.Start(dispatchBackendEvent)
}

func classifyEvent(payload json.RawMessage) eventType {
	var probe eventProbe
	if err := json.Unmarshal(payload, &probe); err != nil {
		return eventTypeDirect
	}
	if probe.RequestContext != nil && probe.RequestContext.HTTP != nil {
		return eventTypeAPIGateway
	}
	if probe.Source != "" && probe.DetailType != "" {
		return eventTypeScheduled
	}
	return eventTypeDirect
}

func dispatchBackendEvent(ctx context.Context, payload json.RawMessage) (json.RawMessage, error) {
	switch classifyEvent(payload) {
	case eventTypeAPIGateway:
		return nil, errors.New("API Gateway events are not supported by the local backend port")
	case eventTypeScheduled:
		var event events.EventBridgeEvent
		if err := json.Unmarshal(payload, &event); err != nil {
			return nil, fmt.Errorf("unmarshal EventBridge event: %w", err)
		}
		log.Printf("Received scheduled event: source=%s detail-type=%s id=%s", event.Source, event.DetailType, event.ID)
		return json.Marshal(map[string]bool{"ok": true})
	default:
		return handleDirectLambdaEvent(ctx, payload)
	}
}

func handleDirectLambdaEvent(ctx context.Context, payload json.RawMessage) (json.RawMessage, error) {
	var request directRequest
	if err := json.Unmarshal(payload, &request); err != nil {
		return nil, fmt.Errorf("unmarshal direct invocation payload: %w", err)
	}
	switch strings.TrimSpace(request.Action) {
	case actionHealthCheck:
		return json.Marshal(map[string]bool{"ok": true})
	case actionGetDailyLog:
		return handleGetDailyLog(ctx)
	case actionPostDailyLog:
		var post postDailyLogRequest
		if err := json.Unmarshal(payload, &post); err != nil {
			return nil, fmt.Errorf("unmarshal %s payload: %w", actionPostDailyLog, err)
		}
		return handlePostDailyLog(ctx, post.Title, post.Contents)
	case actionGetDailyLogImage, actionCreateDailyLogImageUpload, actionSaveDailyLogImage:
		var image dailyLogImageRequest
		if err := json.Unmarshal(payload, &image); err != nil {
			return nil, fmt.Errorf("unmarshal %s payload: %w", request.Action, err)
		}
		switch strings.TrimSpace(request.Action) {
		case actionGetDailyLogImage:
			return handleGetDailyLogImage(ctx, image)
		case actionCreateDailyLogImageUpload:
			return handleCreateDailyLogImageUpload(ctx, image)
		default:
			return handleSaveDailyLogImage(ctx, image)
		}
	case actionQueuePodcastTranscription:
		var queue queuePodcastTranscriptionRequest
		if err := json.Unmarshal(payload, &queue); err != nil {
			return nil, fmt.Errorf("unmarshal %s payload: %w", actionQueuePodcastTranscription, err)
		}
		return handleQueuePodcastTranscription(ctx, queue)
	case actionQueueMinifluxStarred:
		var queue queueMinifluxStarredRequest
		if err := json.Unmarshal(payload, &queue); err != nil {
			return nil, fmt.Errorf("unmarshal %s payload: %w", actionQueueMinifluxStarred, err)
		}
		return handleQueueMinifluxStarred(ctx, queue)
	case actionProcessPodcastTranscription:
		var process processPodcastTranscriptionRequest
		if err := json.Unmarshal(payload, &process); err != nil {
			return nil, fmt.Errorf("unmarshal %s payload: %w", actionProcessPodcastTranscription, err)
		}
		return handleProcessPodcastTranscription(ctx, process)
	case actionPublishCompletedTranscript:
		var publish publishCompletedTranscriptionRequest
		if err := json.Unmarshal(payload, &publish); err != nil {
			return nil, fmt.Errorf("unmarshal %s payload: %w", actionPublishCompletedTranscript, err)
		}
		return handlePublishCompletedTranscription(ctx, publish.Transcription)
	case actionSetTranscriptState:
		var set setTranscriptStateRequest
		if err := json.Unmarshal(payload, &set); err != nil {
			return nil, fmt.Errorf("unmarshal %s payload: %w", actionSetTranscriptState, err)
		}
		return handleSetTranscriptState(ctx, set)
	default:
		return nil, errors.New("unknown direct invocation action")
	}
}
