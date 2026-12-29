import crypto from 'node:crypto';
import https from 'node:https';
import { URL, URLSearchParams } from 'node:url';

export const CONSUMER_CLIENT_IDS: Record<string, string> = {
	at: 'wNv9HJ3ZcFKH4bxvz0LExQuw',
	ch: 'V52nWiniHyVotglJKplSXnX8',
	cz: 'npoAzuJP6okjvJ0NqUq9i5Rv',
	de: 'UJgKOxacIul2BcPJAzrQE6p0',
	dk: 'xWgykqRQSa9THqOXWfzZbxsH',
	es: 'D0Q4NPBR9dwP2EjX4E0_CtHE',
	fr: 'SOiiE3R4tSD0VxYYBvB8Pi_J',
	gb: 'WigtLzKGJE1Wg6yeZUECV8-P',
	hr: 'HD4OUUQYAw_5DtVFSe4-rYzR',
	hu: '2mm2yscHPGJ4tJCVjd6mp-to',
	it: 'ARQyaYB0ZxLxJ1SJcjJgctuV',
	nl: '7ItTbQXQ1wthDOue9jvBQ7Iz',
	pl: 'jWbgLScpvIuqjUoYvf1jS-Is',
	pt: '5ZVD-CuJvpG4YpCO9pQhtrGQ',
	se: '3Mm7m1gD1eU_sUh8yxmShL6S',
	si: 'UTyhG21RchpI8FPbNeb1vFg1',
	sk: 'pGeafLwcC1_BCLr8DRTCVxSt',
	us: 'HpsWh2gzgKqRBduPpkZ4Yui9',
};

export const REDIRECT_URI = 'miele://oauth2-code/';
export const OAUTH_SCOPE = 'openid mcs bpdata zuora';
export const REST_HOST_BY_REGION: Record<string, string> = {
	EU: 'rest-eu.domestic.miele-iot.com',
	AS: 'rest-as.domestic.miele-iot.com',
	EU2: 'rest-eu2.domestic.miele-iot.com',
};

export interface OAuthChallenge {
	verifier: string;
	state: string;
	nonce: string;
	cc: string;
	clientId: string;
	tokenUrl?: string;
}

export interface LoginEndpoints {
	authorize: string;
	token: string;
}

export interface GroupKeyResult {
	groupId: string;
	groupKey: string;
	devices: unknown[];
}

function b64url(buf: Buffer): string {
	return buf
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
}

function httpsRequest(
	method: string,
	urlStr: string,
	opts: {
		headers?: Record<string, string>;
		body?: string | null;
		timeout?: number;
	} = {},
): Promise<{
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: string;
}> {
	return new Promise((resolve, reject) => {
		const u = new URL(urlStr);
		const req = https.request(
			{
				method,
				hostname: u.hostname,
				path: u.pathname + u.search,
				headers: opts.headers || {},
				timeout: opts.timeout ?? 20000,
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (c) => chunks.push(c));
				res.on('end', () =>
					resolve({
						status: res.statusCode || 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString('utf8'),
					}),
				);
			},
		);
		req.on('error', reject);
		req.on('timeout', () =>
			req.destroy(new Error('HTTPS Request Timeout')),
		);
		if (opts.body) {
			req.write(opts.body);
		}
		req.end();
	});
}

const LOCALES_URL = 'https://rest-eu.domestic.miele-iot.com/V3/Locales?org=';
const STANDARD_AUTH_HOST = 'prod.map.miele-iot.com';

/**
 * Fetches country-specific OAuth endpoints from Miele's public Locales API.
 * Countries like Poland (pl) and Italy (it) use api.miele.com instead of
 * prod.map.miele-iot.com. Falls back to null (standard host) on any error.
 */
export async function fetchLoginEndpoints(
	cc: string,
	fetcher: typeof httpsRequest = httpsRequest,
): Promise<LoginEndpoints | null> {
	try {
		const res = await fetcher(
			'GET',
			LOCALES_URL + encodeURIComponent(String(cc).toUpperCase()),
			{
				headers: { Accept: 'application/json' },
				timeout: 5000,
			},
		);
		const parsed = JSON.parse(res.body);
		const entry = Array.isArray(parsed) ? parsed[0] : parsed;
		const endpoints = entry?.ciam?.endpoints as
			| Array<{ type?: string; uri?: string }>
			| undefined;
		const authorize = endpoints?.find((e) => e.type === 'authorize')?.uri;
		const token = endpoints?.find((e) => e.type === 'token')?.uri;
		if (!authorize || !token) {
			return null;
		}
		const isMieleHost = (rawUrl: string): boolean => {
			const u = new URL(rawUrl);
			return (
				u.protocol === 'https:' &&
				/\.miele(-iot)?\.com$/.test(u.hostname)
			);
		};
		if (!isMieleHost(authorize) || !isMieleHost(token)) {
			return null;
		}
		return new URL(authorize).hostname !== STANDARD_AUTH_HOST
			? { authorize, token }
			: null;
	} catch {
		return null;
	}
}

export function buildAuthorizeUrl(
	cc = 'de',
	endpoints: LoginEndpoints | null = null,
): {
	url: string;
	challenge: OAuthChallenge;
} {
	const cleanCc = String(cc).toLowerCase();
	const clientId = CONSUMER_CLIENT_IDS[cleanCc] || CONSUMER_CLIENT_IDS.de;

	const verifier = b64url(crypto.randomBytes(64));
	const challenge = b64url(
		crypto.createHash('sha256').update(verifier).digest(),
	);
	const state = b64url(crypto.randomBytes(16));
	const nonce = b64url(crypto.randomBytes(16));

	const params = new URLSearchParams({
		client_id: clientId,
		response_type: 'code',
		redirect_uri: REDIRECT_URI,
		scope: OAUTH_SCOPE,
		state,
		nonce,
		code_challenge: challenge,
		code_challenge_method: 'S256',
	});

	return {
		url: `${endpoints ? endpoints.authorize : `https://${STANDARD_AUTH_HOST}/${cleanCc}/authorize`}?${params.toString()}`,
		challenge: {
			verifier,
			state,
			nonce,
			cc: cleanCc,
			clientId,
			tokenUrl: endpoints ? endpoints.token : undefined,
		},
	};
}

export function parseRedirectUrl(
	redirectUrl: string,
	expectedState?: string,
): string {
	const q = redirectUrl.includes('?')
		? redirectUrl.slice(redirectUrl.indexOf('?') + 1)
		: '';
	const parsed = new URLSearchParams(q);

	if (parsed.get('error')) {
		throw new Error(
			`OAuth error: ${parsed.get('error')} ${parsed.get('error_description') || ''}`,
		);
	}

	const code = parsed.get('code');
	if (!code) {
		throw new Error('No "code" found in redirect URL');
	}

	const state = parsed.get('state');
	if (expectedState && state !== expectedState) {
		throw new Error(
			'OAuth state mismatch (CSRF protection) – please regenerate login URL',
		);
	}

	return code;
}

export async function exchangeCode(
	challenge: OAuthChallenge,
	code: string,
): Promise<{ access_token: string }> {
	const body = new URLSearchParams({
		grant_type: 'authorization_code',
		code,
		client_id: challenge.clientId,
		redirect_uri: REDIRECT_URI,
		code_verifier: challenge.verifier,
	}).toString();

	const res = await httpsRequest(
		'POST',
		challenge.tokenUrl ||
			`https://${STANDARD_AUTH_HOST}/${challenge.cc}/token`,
		{
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded',
				Accept: 'application/json',
			},
			body,
		},
	);

	let tok: {
		access_token?: string;
		error?: string;
		error_description?: string;
	};
	try {
		tok = JSON.parse(res.body);
	} catch {
		throw new Error(`Non-JSON token response: ${res.body.slice(0, 200)}`);
	}

	if (tok.error || !tok.access_token) {
		throw new Error(
			`Token endpoint error: ${tok.error} ${tok.error_description || ''}`,
		);
	}

	return { access_token: tok.access_token };
}

export interface HouseholdEntry {
	groupId: string;
	groupKey: string;
	devices: unknown[];
	region: string;
}

export interface ReportedHousehold {
	groupId: string;
	deviceCount: number;
	hasKey: boolean;
	region: string;
}

export interface AllHouseholdsResult {
	households: HouseholdEntry[];
	reported: ReportedHousehold[];
	failedServers: string[];
}

export type GroupMatchResult = 'match' | 'other' | 'missing';

export function compareGroupId(
	announced: string | null | undefined,
	configured: string | null | undefined,
): GroupMatchResult {
	const a = String(announced || '').trim();
	if (!a) {
		return 'missing';
	}
	return a.toUpperCase() ===
		String(configured || '')
			.trim()
			.toUpperCase()
		? 'match'
		: 'other';
}

export function explainAuthRejection(
	status: number | undefined,
	groupMatch?: GroupMatchResult,
): string | null {
	if (status === 403) {
		return (
			'HTTP 403 - the appliance knows the GroupID but not the GroupKey. ' +
			"Please sign in again on the 'Login & Pairing' tab with the account the appliance is paired with. " +
			'If that does not help, the internal clock of its Wi-Fi module may be wrong: disconnect the appliance ' +
			'from the power supply for a minute and give it a few minutes afterwards.'
		);
	}
	if (status !== 404) {
		return null;
	}
	const head =
		'HTTP 404 - this usually means that the appliance does not know the GroupID from the settings. ';
	if (groupMatch === 'other') {
		return (
			`${head}It announces a different household: please sign in again on the 'Login & Pairing' tab with the Miele ` +
			'account the appliance is paired with - the result there says whether the household matches.'
		);
	}
	if (groupMatch === 'match') {
		return (
			`${head}It does announce the same household, though: please disconnect it from the power supply ` +
			'for a minute and, if that does not help, set up its Wi-Fi connection again in the Miele app.'
		);
	}
	if (groupMatch === 'missing') {
		return (
			`${head}It announces no household at all: please check in the Miele app that it is fully set up ` +
			'and online, then sign in again.'
		);
	}
	return (
		`${head}Please check in the Miele app that it belongs to the same account and household, ` +
		'then sign in again.'
	);
}

export function formatHouseholdLogLines(
	reported: ReportedHousehold[],
	networkGroups: Array<string | undefined>,
): string[] {
	const validNet = networkGroups
		.map((g) => String(g || '').trim())
		.filter(Boolean);
	return reported.map((h, i) => {
		const hits = validNet.filter(
			(g) => compareGroupId(g, h.groupId) === 'match',
		).length;
		const comparison = validNet.length
			? `announced by ${hits} of ${validNet.length} appliance(s) in your network`
			: 'no appliance found in your network to compare with';
		const server = String(h.region).toUpperCase() === 'AS' ? 'AS' : 'EU';
		return (
			`household ${i + 1} of ${reported.length}: server ${server}, ${h.deviceCount} device(s), ` +
			`${h.hasKey ? 'with' : 'WITHOUT'} GroupKey, ${comparison}`
		);
	});
}

export function formatLoginResultMessage(opts: {
	deviceCount: number;
	householdCount: number;
	matches: boolean | null;
	networkDeviceCount: number;
	serverFailed: boolean;
	keptExisting: boolean;
}): string {
	const {
		deviceCount,
		householdCount,
		matches,
		networkDeviceCount,
		serverFailed,
		keptExisting,
	} = opts;
	if (matches === false) {
		const head =
			householdCount === 1
				? 'The only household in this Miele account does not match'
				: `None of the ${householdCount} households in this Miele account matches`;
		const advice = serverFailed
			? 'One of the two Miele servers did not answer, so a household may be missing: please repeat the login later before changing anything on the appliances.'
			: 'What to do: 1. If you have another Miele account, sign in with that one. 2. Otherwise set up the appliances again in the Miele app and repeat this login.';
		const saved = keptExisting
			? 'Nothing was saved: the GroupKey already stored fits your appliances.'
			: 'The GroupKey was saved, but these appliances will refuse it.';
		return `${head} the ${networkDeviceCount} appliance(s) found in your network. ${advice} ${saved}`;
	}
	const choice =
		householdCount > 1
			? ` (1 of ${householdCount} households in this account)`
			: '';
	const base = `${deviceCount} device(s) found in household${choice}. GroupKey saved.`;
	if (householdCount === 1) {
		return base;
	}
	return matches
		? `${base} It matches the appliances in your network.`
		: `${base} No appliance was found in your network to compare with - if your appliances refuse requests (HTTP 404), it is the wrong household.`;
}

export async function fetchHouseholds(
	accessToken: string,
	region = 'EU',
): Promise<Array<{ groupId: string; groupKey: string; devices: unknown[] }>> {
	const host =
		REST_HOST_BY_REGION[String(region).toUpperCase()] ||
		REST_HOST_BY_REGION.EU;

	const res = await httpsRequest('GET', `https://${host}/V2/GroupKeyId/`, {
		headers: {
			Authorization: `Bearer ${accessToken}`,
			Accept: 'application/json',
			'Accept-Language': 'de-DE',
			'User-Agent': 'Miele@mobile 2.3.3 Android',
		},
	});

	if (res.status === 403) {
		throw new Error(
			`GroupKeyId returned 403 (Token missing mcs scope?): ${res.body.slice(0, 150)}`,
		);
	}
	if (res.status !== 200) {
		throw new Error(
			`GroupKeyId returned HTTP ${res.status}: ${res.body.slice(0, 150)}`,
		);
	}

	const groups = JSON.parse(res.body);
	if (!Array.isArray(groups) || !groups.length) {
		throw Object.assign(
			new Error('No household groups returned for account'),
			{ empty: true },
		);
	}

	return groups.map(
		(g: { groupId?: string; groupKey?: string; devices?: unknown[] }) => ({
			groupId: String(g.groupId || ''),
			groupKey: String(g.groupKey || ''),
			devices: Array.isArray(g.devices) ? g.devices : [],
		}),
	);
}

/**
 * Fetches households from both Miele servers (EU and AS) in parallel,
 * deduplicating valid entries while recording all reported entries for diagnostics.
 */
export async function fetchAllHouseholds(
	accessToken: string,
	region = 'EU',
	fetcher: typeof fetchHouseholds = fetchHouseholds,
): Promise<AllHouseholdsResult> {
	const regions = [
		region,
		String(region).toUpperCase() === 'AS' ? 'EU' : 'AS',
	];
	const settled = await Promise.allSettled(
		regions.map((r) => fetcher(accessToken, r)),
	);
	const households: HouseholdEntry[] = [];
	const reported: ReportedHousehold[] = [];
	const errors: Array<Error & { empty?: boolean }> = [];

	settled.forEach((result, i) => {
		if (result.status === 'rejected') {
			errors.push(result.reason as Error & { empty?: boolean });
			return;
		}
		for (const h of result.value) {
			const normalizedId = String(h.groupId || '').toUpperCase();
			reported.push({
				groupId: normalizedId,
				deviceCount: h.devices.length,
				hasKey: Boolean(h.groupKey),
				region: regions[i],
			});
			const duplicate = households.some(
				(x) => x.groupId.toUpperCase() === normalizedId,
			);
			if (normalizedId && h.groupKey && !duplicate) {
				households.push({ ...h, region: regions[i] });
			}
		}
	});

	const nonEmptyErrors = errors.filter((e) => !e.empty);
	if (!households.length) {
		const reason =
			nonEmptyErrors[0] ||
			errors[0] ||
			new Error('No household with a GroupKey returned.');
		throw Object.assign(reason, { reported });
	}
	return {
		households,
		reported,
		failedServers: nonEmptyErrors.map((e) => e.message),
	};
}

/**
 * Picks the household matching the most LAN-announced mDNS group IDs.
 */
export function selectHousehold<
	T extends { groupId: string; devices: unknown[] },
>(households: T[], networkGroups: Array<string | undefined>): T {
	const seen = networkGroups.map((g) => String(g || '').toUpperCase());
	const hits = (h: T): number =>
		seen.filter((g) => g === h.groupId.toUpperCase()).length;
	return households.reduce((best, h) => (hits(h) > hits(best) ? h : best));
}

/**
 * Chooses the best matching household and indicates whether it matches LAN appliances.
 * Returns `matches: null` when no appliance in the LAN announced a group (e.g. Docker bridge).
 */
export function determineHousehold<
	T extends { groupId: string; devices: unknown[] },
>(
	households: T[],
	networkGroups: Array<string | undefined>,
): { household: T; matches: boolean | null } {
	const seen = networkGroups
		.map((g) =>
			String(g || '')
				.trim()
				.toUpperCase(),
		)
		.filter(Boolean);
	const chosen = selectHousehold(households, seen);
	if (seen.includes(chosen.groupId.toUpperCase())) {
		return { household: chosen, matches: true };
	}
	return {
		household:
			households.find((h) => h.devices.length > 0) || households[0],
		matches: seen.length ? false : null,
	};
}

export async function fetchGroupKey(
	accessToken: string,
	region = 'EU',
): Promise<GroupKeyResult> {
	const { households } = await fetchAllHouseholds(accessToken, region);
	const g = households.find((h) => h.devices.length > 0) || households[0];
	return {
		groupId: g.groupId,
		groupKey: g.groupKey,
		devices: g.devices || [],
	};
}
