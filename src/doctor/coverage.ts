/** What base44-exit-server covers for each SDK surface, and what is left to do when it does not. */
export type Coverage = 'yes' | 'partial' | 'no';

export interface CoverageRow {
  coverage: Coverage;
  note: string;
}

const yes = (note = ''): CoverageRow => ({ coverage: 'yes', note });
const partial = (note: string): CoverageRow => ({ coverage: 'partial', note });
const no = (note: string): CoverageRow => ({ coverage: 'no', note });

export const COVERAGE: Record<string, CoverageRow> = {
  'entities.list': yes(),
  'entities.filter': yes('MongoDB-style operators; $regex runs as a Postgres regex'),
  'entities.get': yes(),
  'entities.create': yes(),
  'entities.update': yes(),
  'entities.delete': yes(),
  'entities.deleteMany': yes(),
  'entities.bulkCreate': yes(),
  'entities.bulkUpdate': yes(),
  'entities.updateMany': yes('$set $rename $unset $inc $mul $min $max $currentDate $addToSet $push $pull'),
  'entities.count': yes(),
  'entities.aggregate': yes(),
  'entities.upsert': yes(),
  'entities.importEntities': yes('CSV'),
  'entities.subscribe': no('realtime updates are not implemented: poll with list()/filter() or add a websocket'),
  'entities.cursorPage': yes(),
  'entities.dynamicName': yes(),
  'entities.User': yes('built-in rules: admins see everyone, users see themselves'),
  'auth.me': yes(),
  'auth.updateMe': yes(),
  'auth.loginViaEmailPassword': yes(),
  'auth.register': yes(),
  'auth.verifyOtp': yes(),
  'auth.resendOtp': yes(),
  'auth.logout': yes(),
  'auth.redirectToLogin': yes('hosted /login page on this server'),
  'auth.loginWithProvider': partial('Google only; other providers and SSO need work'),
  'auth.isAuthenticated': yes(),
  'auth.setToken': yes(),
  'auth.resetPasswordRequest': yes('needs SMTP'),
  'auth.resetPassword': yes(),
  'auth.changePassword': yes(),
  'auth.inviteUser': yes('needs SMTP'),
  'users.inviteUser': yes('needs SMTP'),
  'integrations.Core.InvokeLLM': partial('any OpenAI-compatible endpoint; add_context_from_internet is ignored, one model for all'),
  'integrations.Core.UploadFile': yes('local disk or S3-compatible'),
  'integrations.Core.SendEmail': partial('SMTP; by default only to users of the app; attachments by content, not file_url'),
  'integrations.Core.GenerateImage': partial('needs an OpenAI-compatible images endpoint (LLM_IMAGE_MODEL)'),
  'integrations.Core.ExtractDataFromUploadedFile': no('not implemented: call InvokeLLM with the file text and a JSON schema'),
  'integrations.Core.UploadPrivateFile': yes(),
  'integrations.Core.CreateFileSignedUrl': yes(),
  'integrations.Core.other': no('unknown Core endpoint'),
  'integrations.installable': no('installed integration packages are not available'),
  'integrations.custom': no('custom integrations are not available'),
  'functions.invoke': yes('Deno.serve functions run on Node unmodified; jsr:/https: imports need an npm replacement'),
  'functions.fetch': no('functions.fetch() routes are not implemented; use invoke()'),
  agents: no('AI agents (conversations) are not implemented'),
  'analytics.track': partial('events are stored in b44_events, no dashboard'),
  appLogs: partial('page-view logging is accepted and dropped'),
  connectors: no('OAuth connectors (Google Calendar etc.) need your own OAuth app'),
  asServiceRole: yes('inside functions, via the service token'),
  createClientFromRequest: yes(),
  'app.getPublicSettings': yes(),
  payments: no('Base44 payments are not available: use Stripe directly'),
  sso: no('SSO tokens are not available'),
  mcp: no('MCP consent flow is not available'),
  voice: no('voice sessions are not available'),
  browser: no('browser sessions are not available'),
  actors: no('actors (rooms) are not available'),
  aiGateway: no('AI gateway is not available: point the function at your own LLM endpoint'),
};

export function coverageOf(surface: string): CoverageRow {
  return COVERAGE[surface] ?? no('unknown surface');
}
