package main

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/ssm"
)

type cachedSecret struct {
	env     string
	mu      sync.Mutex
	value   string
	expires time.Time
}

func (s *cachedSecret) read(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if time.Now().Before(s.expires) {
		return s.value, nil
	}
	name := strings.TrimSpace(os.Getenv(s.env))
	if name == "" {
		return "", fmt.Errorf("%s must be set", s.env)
	}
	cfg, err := config.LoadDefaultConfig(ctx)
	if err != nil {
		return "", fmt.Errorf("load AWS config for Parameter Store: %w", err)
	}
	out, err := ssm.NewFromConfig(cfg).GetParameter(ctx, &ssm.GetParameterInput{
		Name: aws.String(name), WithDecryption: aws.Bool(true),
	})
	if err != nil {
		return "", fmt.Errorf("read %s: %w", s.env, err)
	}
	if out.Parameter == nil || strings.TrimSpace(aws.ToString(out.Parameter.Value)) == "" {
		return "", fmt.Errorf("empty parameter for %s", s.env)
	}
	s.value = strings.TrimSpace(*out.Parameter.Value)
	s.expires = time.Now().Add(time.Minute)
	return s.value, nil
}
