/**
 * Channel adapter registry: add a channel by adding one file + one entry here.
 */
import type { Channel, ChannelType, Env } from "../types";
import { feishuChannel } from "./feishu";
import { telegramChannel } from "./telegram";
import { webhookChannel } from "./webhook";

const FACTORIES: Record<ChannelType, (env: Env) => Channel> = {
  feishu: feishuChannel,
  telegram: telegramChannel,
  webhook: webhookChannel,
};

export function createChannel(env: Env, type: ChannelType): Channel {
  const factory = FACTORIES[type];
  if (!factory) throw new Error(`unknown channel type: ${String(type)}`);
  return factory(env);
}

export function createChannels(env: Env): Record<ChannelType, Channel> {
  return {
    feishu: feishuChannel(env),
    telegram: telegramChannel(env),
    webhook: webhookChannel(env),
  };
}
