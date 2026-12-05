import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { App, AssetHashType, CfnOutput, Duration, RemovalPolicy, Stack, TimeZone } from "aws-cdk-lib";
import { DomainName, HttpApi, HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { Certificate } from "aws-cdk-lib/aws-certificatemanager";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import {
  ManagedPolicy,
  OpenIdConnectProvider,
  PolicyStatement,
  Role,
  ServicePrincipal,
  User,
  WebIdentityPrincipal,
} from "aws-cdk-lib/aws-iam";
import { Architecture, Code, Function as LambdaFunction, LayerVersion, Runtime } from "aws-cdk-lib/aws-lambda";
import { RetentionDays } from "aws-cdk-lib/aws-logs";
import { ARecord, HostedZone, RecordTarget } from "aws-cdk-lib/aws-route53";
import { ApiGatewayv2DomainProperties } from "aws-cdk-lib/aws-route53-targets";
import { BlockPublicAccess, Bucket, BucketEncryption, EventType, HttpMethods } from "aws-cdk-lib/aws-s3";
import { LambdaDestination } from "aws-cdk-lib/aws-s3-notifications";
import { Schedule, ScheduleExpression } from "aws-cdk-lib/aws-scheduler";
import { LambdaInvoke } from "aws-cdk-lib/aws-scheduler-targets";
import { Secret } from "aws-cdk-lib/aws-secretsmanager";
import {
  DEFAULT_AWS_REGION,
  DEFAULT_CLAUDE_TRANSCRIBE_MODEL_ID,
  DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER,
  DEFAULT_CREDIT_CARD_BILL_PROCESSED_FOLDER,
  DEFAULT_CSV_INBOX_FOLDER,
  DEFAULT_CSV_PROCESSED_FOLDER,
  DEFAULT_KINDLE_BOOK_PREFIX,
  DEFAULT_KINDLE_DRIVE_PARENT,
  DEFAULT_KINDLE_PROCESSED_FOLDER,
  DEFAULT_NOTES_INBOX_FOLDER,
  DEFAULT_NOTES_PROCESSED_FOLDER,
  DEFAULT_OBSIDIAN_CREDIT_CARD_BILL_FOLDER,
  DEFAULT_OBSIDIAN_DAILY_FOLDER,
  DEFAULT_OBSIDIAN_HOUSEHOLD_BUDGET_FOLDER,
  DEFAULT_OBSIDIAN_INBOX_FOLDER,
  DEFAULT_OBSIDIAN_KINDLE_FOLDER,
  DEFAULT_OBSIDIAN_VAULT_NAME,
  DEFAULT_TYPESAFE_MODEL,
} from "../shared/const.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const lambdaDir = path.join(__dirname, "../lambda");
const mcpDir = path.join(__dirname, "../mcp");
const lambdaLogRetention = RetentionDays.ONE_MONTH;

class NotesPipelineStack extends Stack {
  constructor(scope, id, props) {
    super(scope, id, props);

    const bunLayerArn = process.env.BUN_LAYER_ARN || `arn:aws:lambda:${this.region}:${this.account}:layer:bun:1`;
    const bunLayer = LayerVersion.fromLayerVersionArn(this, "BunLayer", bunLayerArn);

    const createBunFunction = (fnId, { entry, ...rest }) =>
      new LambdaFunction(this, fnId, {
        runtime: Runtime.PROVIDED_AL2023,
        architecture: Architecture.ARM_64,
        handler: "index.fetch",
        layers: [bunLayer],
        code: Code.fromAsset(lambdaDir, {
          assetHashType: AssetHashType.OUTPUT,
          exclude: ["**/*.test.ts"],
          bundling: {
            image: Runtime.PROVIDED_AL2023.bundlingImage,
            environment: {
              ENTRY: path.relative(lambdaDir, entry),
            },
            local: {
              tryBundle(outputDir) {
                execFileSync(
                  "bun",
                  ["build", entry, "--target=bun", "--format=esm", "--outfile", path.join(outputDir, "index.js")],
                  { stdio: "inherit" },
                );
                return true;
              },
            },
          },
        }),
        logRetention: lambdaLogRetention,
        ...rest,
      });

    const secret = new Secret(this, "Credentials", {
      secretName: "notes-pipeline/credentials",
      description:
        "JSON with googleServiceAccount, anthropicApiKey, lineChannelAccessToken, lineUserId, mcpAuthToken, and typesafeApiKey. Replace the generated value before the first run.",
      removalPolicy: RemovalPolicy.RETAIN,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({
          googleServiceAccount: { client_email: "", private_key: "" },
          lineChannelAccessToken: "",
          lineUserId: "",
          mcpAuthToken: "",
          typesafeApiKey: "",
        }),
        generateStringKey: "generated",
      },
    });

    const notesBucket = new Bucket(this, "NotesVaultBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
      cors: [
        {
          allowedOrigins: ["app://obsidian.md", "capacitor://localhost", "http://localhost"],
          allowedMethods: [HttpMethods.GET, HttpMethods.PUT, HttpMethods.POST, HttpMethods.HEAD, HttpMethods.DELETE],
          allowedHeaders: ["*"],
          exposedHeaders: ["ETag"],
          maxAge: 3600,
        },
      ],
    });

    const obsidianSyncUser = new User(this, "ObsidianSyncUser", {
      userName: "notes-pipeline-obsidian-sync",
    });
    notesBucket.grantReadWrite(obsidianSyncUser);

    new CfnOutput(this, "NotesVaultBucketName", {
      value: notesBucket.bucketName,
      description: "S3 bucket name for Obsidian Vault (Remotely Save)",
    });

    new CfnOutput(this, "ObsidianSyncUserName", {
      value: obsidianSyncUser.userName,
      description: "IAM user name for Obsidian Remotely Save plugin",
    });

    const csvInboxBucket = new Bucket(this, "CsvInboxBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new CfnOutput(this, "CsvInboxBucketName", {
      value: csvInboxBucket.bucketName,
      description: "S3 bucket name for household CSV inbox and processed files",
    });

    const notesInboxBucket = new Bucket(this, "NotesInboxBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new CfnOutput(this, "NotesInboxBucketName", {
      value: notesInboxBucket.bucketName,
      description: "S3 bucket name for handwritten notes inbox and processed images",
    });

    const creditCardBillInboxBucket = new Bucket(this, "CreditCardBillInboxBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new CfnOutput(this, "CreditCardBillInboxBucketName", {
      value: creditCardBillInboxBucket.bucketName,
      description: "S3 bucket name for credit card bill PDF inbox and processed files",
    });

    const claudeUsage = new Table(this, "ClaudeUsage", {
      tableName: "notes-pipeline-claude-usage",
      partitionKey: { name: "pk", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const claudeLambdaRole = new Role(this, "ClaudeLambdaRole", {
      roleName: "notes-pipeline-lambda-role",
      assumedBy: new ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole")],
    });
    claudeLambdaRole.addToPolicy(
      new PolicyStatement({
        actions: ["sts:GetWebIdentityToken", "sts:TagGetWebIdentityToken"],
        resources: ["*"],
      }),
    );

    const claudeWifEnv = {
      ANTHROPIC_FEDERATION_RULE_ID: process.env.ANTHROPIC_FEDERATION_RULE_ID || "fdrl_01VJpv84wU3Ku59SutiN8JvT",
      ANTHROPIC_ORGANIZATION_ID: process.env.ANTHROPIC_ORGANIZATION_ID || "fb786537-fd85-4f77-bb33-ff2f4ee312df",
      ANTHROPIC_SERVICE_ACCOUNT_ID: process.env.ANTHROPIC_SERVICE_ACCOUNT_ID || "svac_01PiXvxhG1rhj9q9WUeNiQfN",
      ANTHROPIC_WORKSPACE_ID: process.env.ANTHROPIC_WORKSPACE_ID || "wrkspc_012F6HXZFwjL1n2s475BwsNc",
    };

    const fn = createBunFunction("Handler", {
      entry: path.join(lambdaDir, "inbox/index.ts"),
      role: claudeLambdaRole,
      memorySize: 512,
      timeout: Duration.minutes(5),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        NOTES_BUCKET_NAME: notesBucket.bucketName,
        OBSIDIAN_VAULT_NAME: DEFAULT_OBSIDIAN_VAULT_NAME,
        OBSIDIAN_DAILY_FOLDER: DEFAULT_OBSIDIAN_DAILY_FOLDER,
        OBSIDIAN_INBOX_FOLDER: DEFAULT_OBSIDIAN_INBOX_FOLDER,
        CLAUDE_MODEL_ID: DEFAULT_CLAUDE_TRANSCRIBE_MODEL_ID,
        TYPESAFE_MODEL: DEFAULT_TYPESAFE_MODEL,
        NOTES_INBOX_BUCKET_NAME: notesInboxBucket.bucketName,
        NOTES_INBOX_FOLDER_NAME: DEFAULT_NOTES_INBOX_FOLDER,
        NOTES_PROCESSED_FOLDER_NAME: DEFAULT_NOTES_PROCESSED_FOLDER,
        CLAUDE_USAGE_TABLE_NAME: claudeUsage.tableName,
        ...claudeWifEnv,
      },
    });

    notesBucket.grantReadWrite(fn);
    notesInboxBucket.grantReadWrite(fn);
    notesInboxBucket.addEventNotification(EventType.OBJECT_CREATED, new LambdaDestination(fn), {
      prefix: `${DEFAULT_NOTES_INBOX_FOLDER}/`,
    });

    const csvImport = createBunFunction("CsvImport", {
      functionName: "csv-spreadsheet-import",
      entry: path.join(lambdaDir, "csv/csv-import.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        NOTES_BUCKET_NAME: notesBucket.bucketName,
        OBSIDIAN_VAULT_NAME: DEFAULT_OBSIDIAN_VAULT_NAME,
        OBSIDIAN_HOUSEHOLD_BUDGET_FOLDER: DEFAULT_OBSIDIAN_HOUSEHOLD_BUDGET_FOLDER,
        CSV_INBOX_BUCKET_NAME: csvInboxBucket.bucketName,
        CSV_INBOX_FOLDER_NAME: DEFAULT_CSV_INBOX_FOLDER,
        CSV_PROCESSED_FOLDER_NAME: DEFAULT_CSV_PROCESSED_FOLDER,
      },
    });

    secret.grantRead(csvImport);
    notesBucket.grantReadWrite(csvImport);
    csvInboxBucket.grantReadWrite(csvImport);
    csvInboxBucket.addEventNotification(EventType.OBJECT_CREATED, new LambdaDestination(csvImport), {
      prefix: `${DEFAULT_CSV_INBOX_FOLDER}/`,
      suffix: ".csv",
    });

    const creditCardBillImport = createBunFunction("CreditCardBillImport", {
      functionName: "credit-card-bill-import",
      entry: path.join(lambdaDir, "credit-card-bill/credit-card-bill-import.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        NOTES_BUCKET_NAME: notesBucket.bucketName,
        OBSIDIAN_VAULT_NAME: DEFAULT_OBSIDIAN_VAULT_NAME,
        OBSIDIAN_CREDIT_CARD_BILL_FOLDER: DEFAULT_OBSIDIAN_CREDIT_CARD_BILL_FOLDER,
        CREDIT_CARD_BILL_INBOX_BUCKET_NAME: creditCardBillInboxBucket.bucketName,
        CREDIT_CARD_BILL_INBOX_FOLDER_NAME: DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER,
        CREDIT_CARD_BILL_PROCESSED_FOLDER_NAME: DEFAULT_CREDIT_CARD_BILL_PROCESSED_FOLDER,
      },
    });

    secret.grantRead(creditCardBillImport);
    notesBucket.grantReadWrite(creditCardBillImport);
    creditCardBillInboxBucket.grantReadWrite(creditCardBillImport);
    creditCardBillInboxBucket.addEventNotification(
      EventType.OBJECT_CREATED,
      new LambdaDestination(creditCardBillImport),
      {
        prefix: `${DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER}/`,
        suffix: ".pdf",
      },
    );

    const kindle = createBunFunction("KindleSummarizer", {
      functionName: "craft-kindle-summarizer",
      entry: path.join(lambdaDir, "kindle/kindle.ts"),
      role: claudeLambdaRole,
      memorySize: 512,
      timeout: Duration.minutes(5),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        CLAUDE_MODEL_ID: DEFAULT_CLAUDE_TRANSCRIBE_MODEL_ID,
        OBSIDIAN_KINDLE_FOLDER: DEFAULT_OBSIDIAN_KINDLE_FOLDER,
        KINDLE_DRIVE_PARENT_FOLDER_NAME: DEFAULT_KINDLE_DRIVE_PARENT,
        KINDLE_BOOK_FOLDER_PREFIX: DEFAULT_KINDLE_BOOK_PREFIX,
        KINDLE_PROCESSED_FOLDER_NAME: DEFAULT_KINDLE_PROCESSED_FOLDER,
        CLAUDE_USAGE_TABLE_NAME: claudeUsage.tableName,
        ...claudeWifEnv,
      },
    });

    secret.grantRead(claudeLambdaRole);
    claudeUsage.grantReadWriteData(claudeLambdaRole);

    const obsidianMcp = createBunFunction("ObsidianMcp", {
      functionName: "obsidian-s3-mcp",
      entry: path.join(mcpDir, "index.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        NOTES_BUCKET_NAME: notesBucket.bucketName,
        OBSIDIAN_VAULT_NAME: DEFAULT_OBSIDIAN_VAULT_NAME,
      },
    });

    secret.grantRead(obsidianMcp);
    notesBucket.grantReadWrite(obsidianMcp);

    const driveMcp = createBunFunction("DriveMcp", {
      functionName: "google-drive-mcp",
      entry: path.join(mcpDir, "drive/index.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
      },
    });

    secret.grantRead(driveMcp);

    const lineMcp = createBunFunction("LineMcp", {
      functionName: "line-notification-mcp",
      entry: path.join(mcpDir, "line/index.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
      },
    });

    secret.grantRead(lineMcp);

    const usageMcp = createBunFunction("UsageMcp", {
      functionName: "claude-usage-mcp",
      entry: path.join(mcpDir, "usage/index.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        CLAUDE_USAGE_TABLE_NAME: claudeUsage.tableName,
      },
    });

    secret.grantRead(usageMcp);
    claudeUsage.grantReadWriteData(usageMcp);

    const jevMcp = createBunFunction("JevMcp", {
      functionName: "typesafe-jev-mcp",
      entry: path.join(mcpDir, "jev/index.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        OBSIDIAN_DAILY_FOLDER: DEFAULT_OBSIDIAN_DAILY_FOLDER,
        OBSIDIAN_INBOX_FOLDER: DEFAULT_OBSIDIAN_INBOX_FOLDER,
        TYPESAFE_MODEL: DEFAULT_TYPESAFE_MODEL,
      },
    });

    secret.grantRead(jevMcp);

    const csvUpload = createBunFunction("CsvUpload", {
      functionName: "csv-inbox-upload",
      entry: path.join(lambdaDir, "csv/csv-upload.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        CSV_INBOX_BUCKET_NAME: csvInboxBucket.bucketName,
        CSV_INBOX_FOLDER_NAME: DEFAULT_CSV_INBOX_FOLDER,
      },
    });

    secret.grantRead(csvUpload);
    csvInboxBucket.grantPut(csvUpload);

    const notesUpload = createBunFunction("NotesUpload", {
      functionName: "notes-inbox-upload",
      entry: path.join(lambdaDir, "inbox/notes-upload.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        NOTES_INBOX_BUCKET_NAME: notesInboxBucket.bucketName,
        NOTES_INBOX_FOLDER_NAME: DEFAULT_NOTES_INBOX_FOLDER,
      },
    });

    secret.grantRead(notesUpload);
    notesInboxBucket.grantPut(notesUpload);

    const creditCardBillUpload = createBunFunction("CreditCardBillUpload", {
      functionName: "credit-card-bill-upload",
      entry: path.join(lambdaDir, "credit-card-bill/credit-card-bill-upload.ts"),
      memorySize: 256,
      timeout: Duration.seconds(30),
      reservedConcurrentExecutions: 1,
      environment: {
        SECRET_ID: secret.secretArn,
        BEDROCK_REGION: this.region,
        CREDIT_CARD_BILL_INBOX_BUCKET_NAME: creditCardBillInboxBucket.bucketName,
        CREDIT_CARD_BILL_INBOX_FOLDER_NAME: DEFAULT_CREDIT_CARD_BILL_INBOX_FOLDER,
      },
    });

    secret.grantRead(creditCardBillUpload);
    creditCardBillInboxBucket.grantPut(creditCardBillUpload);

    const mcpRootDomain = process.env.MCP_DOMAIN_NAME || this.node.tryGetContext("mcpDomainName") || "";
    const mcpHostedZoneId = process.env.MCP_HOSTED_ZONE_ID || this.node.tryGetContext("mcpHostedZoneId") || "";
    const mcpCertificateArn = process.env.MCP_CERTIFICATE_ARN || this.node.tryGetContext("mcpCertificateArn") || "";

    if (mcpRootDomain && mcpHostedZoneId && mcpCertificateArn) {
      const mcpHostedZone = HostedZone.fromHostedZoneAttributes(this, "McpHostedZone", {
        hostedZoneId: mcpHostedZoneId,
        zoneName: mcpRootDomain,
      });
      const mcpCertificate = Certificate.fromCertificateArn(this, "McpCertificate", mcpCertificateArn);

      const mountMcpApi = ({ idPrefix, apiName, subdomainPrefix, fn, description }) => {
        const mcpSubdomain = `${subdomainPrefix}.${mcpRootDomain}`;

        const mcpDomain = new DomainName(this, `${idPrefix}Domain`, {
          domainName: mcpSubdomain,
          certificate: mcpCertificate,
        });

        const mcpApi = new HttpApi(this, `${idPrefix}Api`, {
          apiName,
          createDefaultStage: true,
          defaultDomainMapping: {
            domainName: mcpDomain,
          },
        });

        // デフォルトステージにレート制限を設定（ブルートフォース・過剰課金防止）
        const defaultStage = mcpApi.defaultStage?.node.defaultChild;
        if (defaultStage) {
          defaultStage.defaultRouteSettings = {
            throttlingRateLimit: 5,
            throttlingBurstLimit: 10,
          };
        }

        mcpApi.addRoutes({
          path: "/",
          methods: [HttpMethod.POST],
          integration: new HttpLambdaIntegration(`${idPrefix}Integration`, fn),
        });

        new ARecord(this, `${idPrefix}AliasRecord`, {
          zone: mcpHostedZone,
          recordName: subdomainPrefix,
          target: RecordTarget.fromAlias(
            new ApiGatewayv2DomainProperties(mcpDomain.regionalDomainName, mcpDomain.regionalHostedZoneId),
          ),
        });

        new CfnOutput(this, `${idPrefix}EndpointUrl`, {
          value: `https://${mcpSubdomain}/`,
          description,
        });
      };

      mountMcpApi({
        idPrefix: "ObsidianMcp",
        apiName: "obsidian-s3-mcp-api",
        subdomainPrefix: "obsidian",
        fn: obsidianMcp,
        description: "Remote MCP endpoint URL for Obsidian S3 Vault (requires Bearer token)",
      });

      mountMcpApi({
        idPrefix: "DriveMcp",
        apiName: "google-drive-mcp-api",
        subdomainPrefix: "drive",
        fn: driveMcp,
        description: "Remote MCP endpoint URL for Google Drive (requires Bearer token)",
      });

      mountMcpApi({
        idPrefix: "LineMcp",
        apiName: "line-notification-mcp-api",
        subdomainPrefix: "line",
        fn: lineMcp,
        description: "Remote MCP endpoint URL for LINE notifications (requires Bearer token)",
      });

      mountMcpApi({
        idPrefix: "UsageMcp",
        apiName: "claude-usage-mcp-api",
        subdomainPrefix: "usage",
        fn: usageMcp,
        description: "Remote MCP endpoint URL for Claude weekly usage reports (requires Bearer token)",
      });

      mountMcpApi({
        idPrefix: "JevMcp",
        apiName: "typesafe-jev-mcp-api",
        subdomainPrefix: "jev",
        fn: jevMcp,
        description: "Remote MCP endpoint URL for TypeSafe Jev note folder classification (requires Bearer token)",
      });

      mountMcpApi({
        idPrefix: "CsvUpload",
        apiName: "csv-inbox-upload-api",
        subdomainPrefix: "csv-upload",
        fn: csvUpload,
        description: "CSV inbox upload endpoint URL for iOS Shortcuts (requires Bearer token)",
      });

      mountMcpApi({
        idPrefix: "NotesUpload",
        apiName: "notes-inbox-upload-api",
        subdomainPrefix: "notes-upload",
        fn: notesUpload,
        description: "Notes inbox image upload endpoint URL for iOS Shortcuts (requires Bearer token)",
      });

      mountMcpApi({
        idPrefix: "CreditCardBillUpload",
        apiName: "credit-card-bill-upload-api",
        subdomainPrefix: "credit-card-upload",
        fn: creditCardBillUpload,
        description: "Credit card bill PDF upload endpoint URL for iOS Shortcuts (requires Bearer token)",
      });
    }

    const githubOidc = new OpenIdConnectProvider(this, "GitHubOidc", {
      url: "https://token.actions.githubusercontent.com",
      clientIds: ["sts.amazonaws.com"],
    });
    const githubDeploy = new Role(this, "GitHubDeploy", {
      roleName: "notes-pipeline-github-deploy",
      assumedBy: new WebIdentityPrincipal(githubOidc.openIdConnectProviderArn, {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub":
            "repo:suzy1031@51276845/transcribe-save-to-notes-app@1439053334:ref:refs/heads/main",
        },
      }),
    });
    githubDeploy.addToPolicy(
      new PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: ["deploy", "file-publishing", "image-publishing", "lookup"].map(
          (purpose) => `arn:aws:iam::${this.account}:role/cdk-hnb659fds-${purpose}-role-${this.account}-${this.region}`,
        ),
      }),
    );

    new Schedule(this, "KindleSummary", {
      schedule: ScheduleExpression.cron({
        minute: "0",
        hour: "6",
        weekDay: "MON",
        timeZone: TimeZone.ASIA_TOKYO,
      }),
      target: new LambdaInvoke(kindle, { retryAttempts: 0 }),
    });
  }
}

const app = new App();
new NotesPipelineStack(app, "NotesPipelineStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION || DEFAULT_AWS_REGION,
  },
});
