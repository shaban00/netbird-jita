import { App } from "@slack/bolt";
import { env } from "../config/env.js";
import { routeNetBirdCommand } from "../commands/router.js";
import { elapsedMs, errorFields, logger, userMessage } from "../utils/logger.js";
import {
  NETBIRD_ACCESS_CANCEL_REQUEST_MODAL_CALLBACK_ID, NETBIRD_ACCESS_CHANGE_APPROVER_MODAL_CALLBACK_ID,
  NETBIRD_ACCESS_GRANT_MODAL_CALLBACK_ID, NETBIRD_ACCESS_REQUEST_MODAL_CALLBACK_ID, NETBIRD_ACCESS_REVIEW_MODAL_CALLBACK_ID,
  NETBIRD_ACCESS_REJECT_MODAL_CALLBACK_ID, NETBIRD_ACCESS_REVOKE_GRANT_MODAL_CALLBACK_ID, NETBIRD_PROFILE_EDIT_MODAL_CALLBACK_ID,
  NETBIRD_USER_ADD_MODAL_CALLBACK_ID, NETBIRD_USER_ROLE_MODAL_CALLBACK_ID, NETBIRD_USER_NETBIRD_MODAL_CALLBACK_ID, NETBIRD_EXTENSION_REQUEST_MODAL_CALLBACK_ID, NETBIRD_GRANT_EXTEND_MODAL_CALLBACK_ID
} from "./modals.js";
import * as handlers from "../workflows/modal-submissions.js";
import { loadChoices, OPTION_LOADERS } from "./choices.js";
import { loadRoleState } from "../config/roles.js";

export const app = new App({ token: env.SLACK_BOT_TOKEN, appToken: env.SLACK_APP_TOKEN, socketMode: true });

app.use(async ({ next }) => {
  await loadRoleState();
  await next();
});

app.command("/netbird", async (args) => {
  const startedAt = process.hrtime.bigint();
  await args.ack();
  const log = { component: "slack_command", teamId: args.command.team_id, channelId: args.command.channel_id, userId: args.command.user_id };
  try {
    await routeNetBirdCommand(args);
    logger.info({ ...log, durationMs: elapsedMs(startedAt) }, "Slack command handled");
  } catch (error) {
    logger.warn({ ...log, durationMs: elapsedMs(startedAt), error: errorFields(error) }, "Slack command failed");
    await args.respond({ response_type: "ephemeral", text: userMessage(error) });
  }
});

function registerOptions(actionId: string, load: (query: string, body: any, client: any) => Promise<object>) {
  app.options(actionId, async ({ ack, options, body, client }: any) => {
    const startedAt = process.hrtime.bigint();
    const log = { component: "slack_options", actionId, userId: body?.user?.id };
    try {
      const result: any = await load(options?.value ?? "", body, client);
      await ack(result);
      const count = result.options?.length ?? result.option_groups?.reduce((n: number, g: any) => n + g.options.length, 0) ?? 0;
      logger.info({ ...log, count, durationMs: elapsedMs(startedAt) }, "Dropdown options sent");
    } catch (error) {
      logger.warn({ ...log, durationMs: elapsedMs(startedAt), error: errorFields(error) }, "Failed to load options");
      await ack({ options: [] });
    }
  });
}

for (const actionId of Object.keys(OPTION_LOADERS)) {
  registerOptions(actionId, (query, body, client) => {
    let metadata = {};
    try {
      metadata = JSON.parse(body.view?.private_metadata || "{}");
    } catch {
      // ignore: loaders that need it say so in their list
    }
    return loadChoices(actionId, query, { userId: body.user.id, metadata, client });
  });
}

type ViewHandler = (input: { client: any; body: any; view: any }) => Promise<unknown>;
type Validator = (view: any, body: any, client: any) => Record<string, string> | Promise<Record<string, string>>;


function registerView(callbackId: string, handle: ViewHandler, validate?: Validator, closeOnlyThis = false) {
  app.view(callbackId, async ({ ack, body, view, client }: any) => {
    let errors: Record<string, string>;
    try {
      errors = (await validate?.(view, body, client)) ?? {};
    } catch (error) {
      logger.warn({ component: "slack_view", callbackId, error: errorFields(error) }, "Form check failed");
      const firstInput = (view?.blocks ?? []).find((b: any) => b.type === "input")?.block_id;
      errors = firstInput ? { [firstInput]: userMessage(error).slice(0, 150) } : {};
      if (!firstInput) {
        await ack();
        return;
      }
    }
    if (Object.keys(errors).length) {
      await ack({ response_action: "errors", errors });
      return;
    }
    await ack(closeOnlyThis ? undefined : { response_action: "clear" });
    await handle({ client, body, view });
  });
}

registerView(NETBIRD_ACCESS_REQUEST_MODAL_CALLBACK_ID, handlers.handleAccessRequestModalSubmission, handlers.accessRequestModalErrors);
registerView(NETBIRD_ACCESS_CHANGE_APPROVER_MODAL_CALLBACK_ID, handlers.handleAccessChangeApproverModalSubmission, handlers.accessChangeApproverModalErrors);
registerView(NETBIRD_ACCESS_CANCEL_REQUEST_MODAL_CALLBACK_ID, handlers.handleAccessCancelRequestModalSubmission);
registerView(NETBIRD_ACCESS_GRANT_MODAL_CALLBACK_ID, handlers.handleAccessGrantModalSubmission, handlers.accessGrantModalErrors);
registerView(NETBIRD_ACCESS_REVIEW_MODAL_CALLBACK_ID, handlers.handleAccessReviewModalSubmission, handlers.accessReviewModalErrors);
registerView(NETBIRD_ACCESS_REJECT_MODAL_CALLBACK_ID, handlers.handleAccessRejectModalSubmission);
registerView(NETBIRD_ACCESS_REVOKE_GRANT_MODAL_CALLBACK_ID, handlers.handleAccessRevokeGrantModalSubmission);
registerView(NETBIRD_PROFILE_EDIT_MODAL_CALLBACK_ID, handlers.handleProfileSaveSubmission, handlers.profileEditModalErrors, true);
registerView(NETBIRD_USER_ADD_MODAL_CALLBACK_ID, handlers.handleUserAddSubmission, handlers.addUserModalErrors);
registerView(NETBIRD_USER_ROLE_MODAL_CALLBACK_ID, handlers.handleUserRoleSubmission, handlers.userRoleModalErrors);
registerView(NETBIRD_USER_NETBIRD_MODAL_CALLBACK_ID, handlers.handleUserNetBirdSubmission);
registerView(NETBIRD_EXTENSION_REQUEST_MODAL_CALLBACK_ID, handlers.handleExtensionRequestSubmission, handlers.extensionRequestModalErrors);
registerView(NETBIRD_GRANT_EXTEND_MODAL_CALLBACK_ID, handlers.handleGrantExtendSubmission);

for (const callbackId of [NETBIRD_USER_ROLE_MODAL_CALLBACK_ID, NETBIRD_USER_NETBIRD_MODAL_CALLBACK_ID]) {
  app.view({ callback_id: callbackId, type: "view_closed" }, async ({ ack, body, client }: any) => {
    await ack();
    await handlers.handleUserRoleModalClosed({ client, body });
  });
}

const actions: Record<string, (input: { client: any; body: any }) => Promise<void>> = {
  protocol: handlers.handleSelectionChangeAction,
  ssh_access: handlers.handleSelectionChangeAction,
  netbird_destination_select: handlers.handleSelectionChangeAction,
  profile: handlers.handleRequestFormChangeAction,
  netbird_my_peer_select: handlers.handleRequestFormChangeAction,
  netbird_access_change_approver: handlers.handleAccessChangeApproverAction,
  netbird_access_cancel_request: handlers.handleAccessCancelRequestAction,
  netbird_access_revoke_grant: handlers.handleAccessRevokeGrantAction,
  netbird_access_approve: handlers.handleAccessApproveAction,
  netbird_access_review: handlers.handleAccessReviewAction,
  netbird_access_reject: handlers.handleAccessRejectAction,
  netbird_profile_new: handlers.handleProfileNewAction,
  netbird_profile_edit: handlers.handleProfileEditAction,
  netbird_profile_delete: handlers.handleProfileDeleteAction,
  netbird_user_add: handlers.handleUserAddAction,
  netbird_user_role_change: handlers.handleUserRoleChangeAction,
  netbird_extension_request: handlers.handleExtensionRequestAction,
  netbird_extension_approve: handlers.handleExtensionApproveAction,
  netbird_extension_reject: handlers.handleExtensionRejectAction,
  netbird_grant_extend: handlers.handleGrantExtendAction
};
for (const [actionId, handle] of Object.entries(actions)) {
  app.action(actionId, async ({ ack, body, client }: any) => {
    await ack();
    // How long Slack took to deliver the click. Modals must open within 3s of the click.
    const clickedAt = Number(body.actions?.[0]?.action_ts) * 1000;
    const deliveryMs = Number.isFinite(clickedAt) ? Date.now() - clickedAt : undefined;
    const startedAt = process.hrtime.bigint();
    await handle({ client, body });
    logger.info({ component: "slack_action", actionId, userId: body.user?.id, deliveryMs, durationMs: elapsedMs(startedAt) }, "Slack action handled");
  });
}

app.error(async (error) => {
  logger.error({ component: "slack", error: errorFields(error) }, "Unhandled Slack handler error");
});
