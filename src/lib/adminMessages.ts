import fs from 'node:fs';
import path from 'node:path';
import * as utils from '@iobroker/adapter-core';
import { type BackupData, MieleBackup } from './backup.js';
import {
	buildAuthorizeUrl,
	compareGroupId,
	determineHousehold,
	exchangeCode,
	fetchAllHouseholds,
	fetchLoginEndpoints,
	formatHouseholdLogLines,
	formatLoginResultMessage,
	type OAuthChallenge,
	parseRedirectUrl,
	type ReportedHousehold,
} from './cloud.js';
import { MieleDiscovery } from './discovery.js';
import type { AdapterConfig } from './types.js';

export interface AdminMessageContext {
	namespace: string;
	cfg: AdapterConfig;
	log: ioBroker.Logger;
	abortSignal: AbortSignal;
	setTimeout: (
		handler: (...args: unknown[]) => void,
		timeout: number,
	) => unknown;
	clearTimeout: (id: unknown) => void;
	sendTo: (
		target: string,
		command: string,
		message: unknown,
		callback: ioBroker.Message['callback'],
	) => void;
	updateConfig: (newConfig: Partial<AdapterConfig>) => Promise<unknown>;
	getChallenge: () => OAuthChallenge | undefined;
	setChallenge: (challenge: OAuthChallenge | undefined) => void;
	onCredentialsUpdated: (groupId: string, groupKey: string) => void;
}

function getChallengeFilePath(namespace: string): string {
	try {
		return path.join(
			utils.getAbsoluteDefaultDataDir(),
			`miele_oauth_challenge_${namespace}.json`,
		);
	} catch {
		return path.join(
			process.cwd(),
			`.miele_oauth_challenge_${namespace}.json`,
		);
	}
}

/**
 * Handles Admin UI sendTo messages (OAuth pairing, encrypted backup export/import, mDNS discovery).
 */
export async function handleAdminMessage(
	ctx: AdminMessageContext,
	obj: ioBroker.Message,
): Promise<void> {
	if (!obj?.command || obj.command.startsWith('dm:')) {
		return;
	}

	const respond = (response: unknown): void => {
		if (obj.callback) {
			ctx.sendTo(obj.from, obj.command, response, obj.callback);
		}
	};

	try {
		switch (obj.command) {
			case 'getAuthorizeUrl': {
				const cc =
					(obj.message as { country?: string })?.country ||
					ctx.cfg.country ||
					'de';
				const endpoints = await fetchLoginEndpoints(cc);
				const { url, challenge } = buildAuthorizeUrl(cc, endpoints);
				ctx.setChallenge(challenge);
				try {
					fs.writeFileSync(
						getChallengeFilePath(ctx.namespace),
						JSON.stringify(challenge),
						'utf8',
					);
				} catch {
					// Ignore file write failure
				}
				respond({
					success: true,
					url,
					openUrl: url,
					window: '_blank',
				});
				break;
			}

			case 'fetchGroupKey': {
				const msg = obj.message as { redirectUrl?: string };
				const redirectUrl =
					msg?.redirectUrl || ctx.cfg.redirectUrl || '';

				if (!redirectUrl) {
					respond({
						success: false,
						error: 'No redirect URL provided',
					});
					return;
				}

				let challenge = ctx.getChallenge();
				if (!challenge) {
					try {
						const p = getChallengeFilePath(ctx.namespace);
						if (fs.existsSync(p)) {
							challenge = JSON.parse(fs.readFileSync(p, 'utf8'));
							ctx.setChallenge(challenge);
						}
					} catch {
						// Ignore file read failure
					}
				}
				if (!challenge) {
					const cc = ctx.cfg.country || 'de';
					challenge = buildAuthorizeUrl(cc).challenge;
				}

				const code = parseRedirectUrl(redirectUrl, challenge.state);
				const tokenRes = await exchangeCode(challenge, code);

				// Discover LAN-announced household group IDs (ignoring own push listener port)
				const pushPort = ctx.cfg.pushPort || 18082;
				let networkGroups: string[] = [];
				try {
					const found = await MieleDiscovery.discover(
						2500,
						undefined,
						{
							setTimeout: (fn, ms) => ctx.setTimeout(fn, ms),
							clearTimeout: (id) => ctx.clearTimeout(id),
						},
						ctx.abortSignal,
					);
					networkGroups = found
						.filter(
							(d) => d.port !== pushPort && Boolean(d.groupId),
						)
						.map((d) => String(d.groupId));
				} catch {
					// Ignore mDNS failure (e.g. Docker bridge network)
				}

				let allRes: Awaited<ReturnType<typeof fetchAllHouseholds>>;
				try {
					allRes = await fetchAllHouseholds(tokenRes.access_token);
				} catch (err) {
					const reported = (
						err as Error & { reported?: ReportedHousehold[] }
					).reported;
					if (Array.isArray(reported) && reported.length > 0) {
						for (const line of formatHouseholdLogLines(
							reported,
							networkGroups,
						)) {
							ctx.log.info(`Login: ${line}`);
						}
					}
					throw err;
				}

				for (const line of formatHouseholdLogLines(
					allRes.reported,
					networkGroups,
				)) {
					ctx.log.info(`Login: ${line}`);
				}
				for (const failMsg of allRes.failedServers) {
					ctx.log.warn(
						`Login: secondary Miele server failed: ${failMsg}`,
					);
				}

				try {
					const p = getChallengeFilePath(ctx.namespace);
					if (fs.existsSync(p)) {
						fs.unlinkSync(p);
					}
				} catch {
					// Ignore file remove failure
				}

				const { household: keyRes, matches } = determineHousehold(
					allRes.households,
					networkGroups,
				);

				const existingGroupId = (
					ctx.cfg.manualGroupId ||
					ctx.cfg.groupId ||
					''
				).trim();
				const existingGroupKey = (
					ctx.cfg.manualGroupKey ||
					ctx.cfg.groupKey ||
					''
				).trim();
				const existingFits =
					Boolean(existingGroupId && existingGroupKey) &&
					networkGroups.some(
						(g) => compareGroupId(g, existingGroupId) === 'match',
					);
				const keptExisting = matches === false && existingFits;

				if (!keptExisting) {
					await ctx.updateConfig({
						groupId: keyRes.groupId,
						groupKey: keyRes.groupKey,
						manualGroupId: keyRes.groupId,
						manualGroupKey: keyRes.groupKey,
					});
					ctx.onCredentialsUpdated(keyRes.groupId, keyRes.groupKey);
				}

				const summary = formatLoginResultMessage({
					deviceCount: keyRes.devices.length,
					householdCount: allRes.households.length,
					matches,
					networkDeviceCount: networkGroups.length,
					serverFailed: allRes.failedServers.length > 0,
					keptExisting,
				});

				if (matches === false) {
					ctx.log.warn(`Login: ${summary}`);
				} else {
					ctx.log.info(`Login: ${summary}`);
				}

				respond({
					success: true,
					groupId: keptExisting ? existingGroupId : keyRes.groupId,
					deviceCount: keyRes.devices.length,
					result: summary,
					toast: summary,
					...(keptExisting
						? {}
						: {
								native: {
									groupId: keyRes.groupId,
									groupKey: keyRes.groupKey,
									manualGroupId: keyRes.groupId,
									manualGroupKey: keyRes.groupKey,
								},
							}),
				});
				break;
			}

			case 'exportBackup': {
				const msg = obj.message as {
					passphrase?: string;
					groupId?: string;
					manualGroupId?: string;
					groupKey?: string;
					manualGroupKey?: string;
				};
				const passphrase = msg?.passphrase || ctx.cfg.backupPassphrase;
				if (!passphrase || passphrase.trim().length < 4) {
					respond({
						success: false,
						error: 'Passphrase must be at least 4 characters long',
					});
					return;
				}

				const cfg = ctx.cfg;
				const groupId = (
					msg?.groupId ||
					msg?.manualGroupId ||
					cfg.groupId ||
					cfg.manualGroupId ||
					''
				).trim();
				const groupKey = (
					msg?.groupKey ||
					msg?.manualGroupKey ||
					cfg.groupKey ||
					cfg.manualGroupKey ||
					''
				).trim();

				if (!groupId || !groupKey) {
					respond({
						success: false,
						error: 'No credentials to export! Please perform pairing or enter GroupID and GroupKey first.',
						result: 'Error: No credentials found! Please perform pairing or enter Household GroupID and GroupKey first.',
					});
					return;
				}

				try {
					const backupStr = MieleBackup.encrypt(
						{
							groupId,
							groupKey,
							manualDevices: cfg.manualDevices,
						},
						passphrase,
					);

					respond({
						success: true,
						backup: backupStr,
						result: `Encrypted backup generated successfully for GroupID ${groupId}!\n\nIMPORTANT: Please copy and store this backup string in your password manager now! For security reasons, it will disappear after saving and closing.`,
						toast: 'Backup generated! Please save the string to your password manager.',
						native: {
							backupExportPayload: backupStr,
							backupPayload: backupStr,
						},
					});
				} catch (err) {
					respond({
						success: false,
						error: (err as Error).message,
					});
				}
				break;
			}

			case 'importBackup': {
				const msg = obj.message as {
					backup?: string;
					passphrase?: string;
				};
				const passphrase = (
					msg?.passphrase ||
					ctx.cfg.backupPassphrase ||
					''
				).trim();
				const backupStr = (
					typeof msg?.backup === 'string' ? msg.backup : ''
				).trim();

				// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal check for unexpanded placeholder
				if (!backupStr || backupStr === '${data.backupPayload}') {
					respond({
						success: false,
						error: 'Backup data is empty! Please paste a valid backup string into the field.',
					});
					return;
				}
				if (!passphrase) {
					respond({
						success: false,
						error: 'Passphrase is required to decrypt the backup data.',
					});
					return;
				}

				try {
					let data: BackupData;
					try {
						data = MieleBackup.decrypt(backupStr, passphrase);
					} catch (firstErr) {
						try {
							data = MieleBackup.decrypt(
								backupStr,
								// biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal fallback
								'${data.backupPassphrase}',
							);
						} catch {
							throw firstErr;
						}
					}

					if (!data.groupId || !data.groupKey) {
						respond({
							success: false,
							error: 'Backup contains no credentials (empty GroupID or GroupKey)!',
							result: 'Error: The decrypted backup contains no credentials!',
						});
						return;
					}

					const restoredManualDevices =
						data.manualDevices || ctx.cfg.manualDevices;
					const disableAutoDiscovery =
						Array.isArray(restoredManualDevices) &&
						restoredManualDevices.some(
							(d) => d.ip?.trim() && d.enabled !== false,
						);

					await ctx.updateConfig({
						manualGroupId: data.groupId,
						manualGroupKey: data.groupKey,
						groupId: data.groupId,
						groupKey: data.groupKey,
						manualDevices: restoredManualDevices,
						...(disableAutoDiscovery
							? { autoDiscovery: false }
							: {}),
					});

					ctx.log.info(
						`Successfully restored configuration from backup (GroupID: ${data.groupId})`,
					);
					respond({
						success: true,
						groupId: data.groupId,
						result: `Backup successfully restored! (GroupID: ${data.groupId})`,
						toast: `Backup restored! GroupID: ${data.groupId}`,
						native: {
							manualGroupId: data.groupId,
							manualGroupKey: data.groupKey,
							groupId: data.groupId,
							groupKey: data.groupKey,
							manualDevices: restoredManualDevices,
							...(disableAutoDiscovery
								? { autoDiscovery: false }
								: {}),
						},
					});
				} catch (err) {
					ctx.log.warn(
						`Failed to restore backup: ${(err as Error).message}`,
					);
					respond({
						success: false,
						error: (err as Error).message,
					});
				}
				break;
			}

			case 'discover': {
				const discovered = await MieleDiscovery.discover(
					4000,
					undefined,
					{
						setTimeout: (fn, ms) => ctx.setTimeout(fn, ms),
						clearTimeout: (id) => ctx.clearTimeout(id),
					},
					ctx.abortSignal,
				);
				respond({ success: true, devices: discovered });
				break;
			}

			default:
				respond({ error: `Unsupported command: ${obj.command}` });
				break;
		}
	} catch (err) {
		ctx.log.error(
			`Message handler error for ${obj.command}: ${(err as Error).message}`,
		);
		respond({ success: false, error: (err as Error).message });
	}
}
