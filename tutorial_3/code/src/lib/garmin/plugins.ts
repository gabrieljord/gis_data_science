import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { GarminWaypoint } from './types';

export interface GarminWaypointReceivedEvent {
	device?: string;
	batchId: string;
	receivedAt?: number;
	points: GarminWaypoint[];
}

export interface GarminBridgeStatusEvent {
	sdkReady: boolean;
	status: string;
	registeredDevices: number;
	watchAppUuid: string;
	error?: string;
}

export interface GarminSyncPluginInterface {
	getStatus(): Promise<GarminBridgeStatusEvent>;
	reconnect(): Promise<GarminBridgeStatusEvent>;
	exportGeoJson(options: {
		geojson: string;
		filename?: string;
	}): Promise<{ ok: boolean; path: string }>;
	openPwaImport(options: { url: string }): Promise<{ ok: boolean }>;
	addListener(
		eventName: 'garminWaypointReceived',
		listenerFunc: (event: GarminWaypointReceivedEvent) => void
	): Promise<PluginListenerHandle>;
	addListener(
		eventName: 'garminConnectionState',
		listenerFunc: (event: GarminBridgeStatusEvent) => void
	): Promise<PluginListenerHandle>;
}

export const GarminSync = registerPlugin<GarminSyncPluginInterface>('GarminSync');
