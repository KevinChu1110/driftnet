import { addSubscription, pushToAll, removeSubscription, subscriptions, vapidKeys } from "../push.ts";
import type { Route } from "../route.ts";

/** Notifications on this catalogue's devices. The admin password (or the cloud account's owner) only. */
export const routes: Route[] = [
  {
    // The key a browser subscribes with, and the devices that have.
    method: "GET",
    pattern: "/api/push",
    access: "password",
    handler: ({ send, app: { dn } }) =>
      send(200, { publicKey: vapidKeys(dn.store).publicKey, devices: subscriptions(dn.store).map((s) => ({ endpoint: s.endpoint, label: s.label, createdAt: s.createdAt })) }),
  },
  {
    method: "POST",
    pattern: "/api/push",
    access: "password",
    handler: async ({ send, json, app: { dn } }) => {
      const body = await json<{ subscription?: unknown; label?: unknown }>();
      try {
        const s = addSubscription(dn.store, body.subscription, typeof body.label === "string" ? body.label : "");
        send(200, { ok: true, label: s.label });
      } catch (err) {
        send(400, { error: (err as Error).message });
      }
    },
  },
  {
    method: "DELETE",
    pattern: "/api/push",
    access: "password",
    handler: async ({ send, json, app: { dn } }) => {
      const body = await json<{ endpoint?: unknown }>();
      send(removeSubscription(dn.store, String(body.endpoint ?? "")) ? 200 : 404, { ok: true });
    },
  },
  {
    // A test notification to every device, to see it arrive.
    method: "POST",
    pattern: "/api/push/test",
    access: "password",
    handler: async ({ send, json, app: { dn } }) => {
      const body = await json<{ title?: unknown; body?: unknown }>();
      const results = await pushToAll(dn.store, {
        title: String(body.title ?? "driftnet").slice(0, 80),
        body: String(body.body ?? "Notifications are on.").slice(0, 200),
        url: "/",
        tag: "test",
      });
      send(200, { results });
    },
  },
];
