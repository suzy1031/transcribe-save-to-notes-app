import type { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

export interface SecretsClientLike {
  send(command: GetSecretValueCommand): Promise<{ SecretString?: string }>;
}

export interface LambdaContextLike {
  getRemainingTimeInMillis(): number;
}

export interface AnthropicWifConfig {
  federationRuleId: string;
  organizationId: string;
  serviceAccountId: string;
  workspaceId: string;
}

export interface BaseSettings {
  secretId: string;
  bedrockModelId: string;
  bedrockRegion: string;
  notesBucketName: string;
  obsidianVaultName: string;
  obsidianDailyFolder: string;
  obsidianInboxFolder: string;
  anthropicApiKey: string;
  anthropicWif?: AnthropicWifConfig;
  claudeModelId: string;
  typesafeApiKey: string;
  typesafeModel: string;
  transcriptionProvider: string;
  lineChannelAccessToken: string;
  lineUserId: string;
}

export interface Credentials {
  anthropicApiKey?: string;
  lineChannelAccessToken: string;
  lineUserId: string;
  mcpAuthToken?: string;
  typesafeApiKey?: string;
}
