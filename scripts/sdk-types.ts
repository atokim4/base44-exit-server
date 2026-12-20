// Response types of @base44/sdk 0.8.67, collected for JSON Schema generation (scripts/gen-sdk-schemas.ts).
import type {
  AppPublicSettingsResponse,
  CreateFileSignedUrlResult,
  DeleteManyResult,
  DeleteResult,
  EntityAggregateResult,
  EntityPage,
  EntityUpsertResult,
  GenerateImageResult,
  ImportResult,
  LoginResponse,
  UpdateManyResult,
  UploadFileResult,
  UploadPrivateFileResult,
  User,
} from '@base44/sdk';

/**
 * Copy of the SDK's internal `interface ServerEntityFields` (dist/modules/entities.types.d.ts, not exported).
 * test/sdk-schemas.test.ts fails if the copy drifts from the installed SDK.
 */
// BEGIN ServerEntityFields
export interface ServerEntityFields {
    id: string;
    created_date: string;
    updated_date: string;
    created_by?: string | null;
    created_by_id?: string | null;
    is_sample?: boolean;
}
// END ServerEntityFields

/** A record as the SDK types it: your fields plus the server fields (EntityRecord = registry type & ServerEntityFields). */
export type ProbeRecord = { title: string; status?: string; priority?: number; tags?: string[] } & ServerEntityFields;
export type ProbeArray = ProbeRecord[];
export type ProbePage = EntityPage<ProbeRecord>;
export type ProbeDistinctPage = EntityPage<string>;
export type ProbeUpsert = EntityUpsertResult<ProbeRecord>;
export type ProbeImport = ImportResult<ProbeRecord>;
export type SdkUser = User;
export type SdkLogin = LoginResponse;
export type SdkDelete = DeleteResult;
export type SdkDeleteMany = DeleteManyResult;
export type SdkUpdateMany = UpdateManyResult;
export type SdkAggregate = EntityAggregateResult;
export type SdkUploadFile = UploadFileResult;
export type SdkUploadPrivateFile = UploadPrivateFileResult;
export type SdkSignedUrl = CreateFileSignedUrlResult;
export type SdkGenerateImage = GenerateImageResult;
export type SdkPublicSettings = AppPublicSettingsResponse;
