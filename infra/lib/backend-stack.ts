import * as cdk from "aws-cdk-lib";
import * as events from "aws-cdk-lib/aws-events";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

const deepgramAPIKeySecretName = "apps-debugjois-dev/deepgram-api-key";
// Created outside this stack (see infra README) so the Lambda's dynamic
// reference never resolves a new, still-empty secret on first deploy.
const minifluxAPITokenSecretName = "apps-debugjois-dev/miniflux-api-token";
const deepgramParameter = `/${deepgramAPIKeySecretName}`;
const minifluxParameter = `/${minifluxAPITokenSecretName}`;
const transcriptBucketArn = "arn:aws:s3:::debugjois-dev-site";

export class AppDebugJoisDevBackendStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);

    const backendImageUri = new cdk.CfnParameter(this, "BackendImageUri", {
      description:
        "Immutable ECR image URI for the backend Lambda, for example repo@sha256:...",
      type: "String",
    });

    const deepgramAPIKeySecret = new secretsmanager.CfnSecret(
      this,
      "DeepgramAPIKeySecret",
      {
        description: "Deepgram API key for the apps.debugjois.dev backend",
        name: deepgramAPIKeySecretName,
      },
    );
    deepgramAPIKeySecret.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const transcriptBucket = s3.Bucket.fromBucketArn(
      this,
      "TranscriptBucket",
      transcriptBucketArn,
    );

    const backendRole = new iam.Role(this, "BackendLambdaRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "service-role/AWSLambdaBasicExecutionRole",
        ),
      ],
      roleName: "apps-debugjois-dev-backend-lambda-role",
    });

    transcriptBucket.grantReadWrite(backendRole);
    backendRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [deepgramParameter, minifluxParameter].map((name) =>
          this.formatArn({ service: "ssm", resource: `parameter${name}` }),
        ),
      }),
    );

    // Logger images pass through here between browsers and Google Drive, by
    // presigned URLs, because they outgrow Lambda's 6 MB payloads. Every
    // object is a copy, so they expire.
    const loggerImagesBucket = new s3.Bucket(this, "LoggerImagesBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [
        { abortIncompleteMultipartUploadAfter: cdk.Duration.days(1), expiration: cdk.Duration.days(7) },
      ],
      // The presigned URL authorizes each request; CORS only lets the logger,
      // including local and Amp portal dev servers, upload from a page.
      cors: [
        {
          allowedHeaders: ["*"],
          allowedMethods: [s3.HttpMethods.PUT],
          allowedOrigins: ["*"],
          maxAge: 3600,
        },
      ],
    });
    loggerImagesBucket.grantReadWrite(backendRole);

    const backendLambda = new lambda.CfnFunction(this, "BackendLambda", {
      architectures: ["x86_64"],
      code: {
        imageUri: backendImageUri.valueAsString,
      },
      description: "apps.debugjois.dev backend Lambda",
      environment: {
        variables: {
          DEEPGRAM_API_KEY: `{{resolve:secretsmanager:${deepgramAPIKeySecretName}}}`,
          DEEPGRAM_API_KEY_PARAMETER: deepgramParameter,
          GOOGLE_APPLICATION_CREDENTIALS: "/gcp-credentials.json",
          LOGGER_IMAGES_BUCKET: loggerImagesBucket.bucketName,
          MINIFLUX_API_TOKEN: `{{resolve:secretsmanager:${minifluxAPITokenSecretName}}}`,
          MINIFLUX_API_TOKEN_PARAMETER: minifluxParameter,
        },
      },
      memorySize: 1024,
      packageType: "Image",
      role: backendRole.roleArn,
      timeout: 900,
    });
    backendLambda.node.addDependency(deepgramAPIKeySecret);

    new iam.Policy(this, "BackendLambdaSelfInvokePolicy", {
      roles: [backendRole],
      statements: [
        new iam.PolicyStatement({
          actions: ["lambda:InvokeFunction"],
          resources: [backendLambda.attrArn],
        }),
      ],
    });

    // EventBridge cron expressions are UTC-only.
    const queueMinifluxStarredRule = new events.CfnRule(
      this,
      "QueueMinifluxStarredRule",
      {
        description:
          "Queue starred Miniflux podcast entries for transcription once a day",
        scheduleExpression: "cron(0 4 * * ? *)",
        state: "ENABLED",
        targets: [
          {
            arn: backendLambda.attrArn,
            id: "BackendLambda",
            input: JSON.stringify({ action: "queue-miniflux-starred" }),
          },
        ],
      },
    );

    new lambda.CfnPermission(this, "QueueMinifluxStarredRuleInvokePermission", {
      action: "lambda:InvokeFunction",
      functionName: backendLambda.attrArn,
      principal: "events.amazonaws.com",
      sourceArn: queueMinifluxStarredRule.attrArn,
    });

    new cdk.CfnOutput(this, "LambdaFunctionArn", {
      value: backendLambda.attrArn,
      description: "Backend Lambda function ARN",
    });
    new cdk.CfnOutput(this, "LambdaFunctionName", {
      value: backendLambda.ref,
      description: "Backend Lambda function name",
    });
    new cdk.CfnOutput(this, "BackendDeployedImageUri", {
      value: backendImageUri.valueAsString,
      description: "Backend Lambda image URI",
    });
    new cdk.CfnOutput(this, "LoggerImagesBucketName", {
      value: loggerImagesBucket.bucketName,
      description: "S3 bucket that stages logger images",
    });
    new cdk.CfnOutput(this, "BackendLambdaRoleArn", {
      value: backendRole.roleArn,
      description: "Backend Lambda execution role ARN",
    });
    new cdk.CfnOutput(this, "DeepgramAPIKeySecretArn", {
      value: deepgramAPIKeySecret.attrId,
      description: "Secrets Manager ARN for the Deepgram API key",
    });
    new cdk.CfnOutput(this, "DeepgramAPIKeySecretName", {
      value: deepgramAPIKeySecretName,
      description: "Secrets Manager name for the Deepgram API key",
    });
    new cdk.CfnOutput(this, "MinifluxAPITokenSecretName", {
      value: minifluxAPITokenSecretName,
      description: "Secrets Manager name for the Miniflux API token",
    });
  }
}
