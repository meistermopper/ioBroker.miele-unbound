/**
 * Feature flag of js-controller 8+, which tracks used resources (ports, serial ports, ...) per host.
 */
export const USED_RESOURCES_FEATURE = 'CONTROLLER_USED_RESOURCES';

export type UsedResourceType = 'tcpPort' | 'udpPort' | 'serialPort';

export interface UsedResourceAdapter {
	supportsFeature?: (feature: string) => boolean;
	registerUsedResource?: (
		type: UsedResourceType,
		data: Record<string, string | number>,
	) => Promise<void> | void;
	log?: {
		warn: (msg: string) => void;
	};
}

/**
 * Report a resource this instance uses to js-controller, which lists it per host
 * and warns when it is used twice. Does nothing on older js-controller versions
 * without the registry.
 */
export async function registerUsedResource(
	adapter: UsedResourceAdapter | null | undefined,
	type: UsedResourceType,
	data: Record<string, string | number>,
): Promise<boolean> {
	if (
		!adapter ||
		typeof adapter.registerUsedResource !== 'function' ||
		typeof adapter.supportsFeature !== 'function' ||
		!adapter.supportsFeature(USED_RESOURCES_FEATURE)
	) {
		return false;
	}
	try {
		await adapter.registerUsedResource(type, data);
		return true;
	} catch (err) {
		adapter.log?.warn(
			`Cannot report the used ${type} ${JSON.stringify(data)} to js-controller: ${(err as Error).message}`,
		);
		return false;
	}
}
