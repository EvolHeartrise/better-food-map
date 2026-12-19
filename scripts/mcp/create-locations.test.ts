/// <reference types="bun-types" />
// Tests createLocationsBatch — the orchestration layer BETWEEN the create_locations
// / import_chain MCP tools and the db-write insertLocations primitive. Extracted
// from db-mcp-server.ts (which starts a stdio MCP server on import) so these
// semantics — id-skip idempotency, skip_invalid all-or-nothing vs per-row,
// coordinate-exact dedup (map + in-batch), near-duplicate same-name warnings, and
// osm_id coordinate/address resolution — run against the real migration schema via
// the in-memory D1 adapter without an MCP server. See finding #98.

import { test, expect } from 'bun:test';
import {
	getLocationById,
	getFoodByLocation,
	countLocations,
	insertBrand,
	insertMenu
} from '../../src/lib/server/db-write';
import { freshDb } from '../test-d1';
import type { StoredPoi } from '../osm/poi-store';
import {
	createLocationsBatch,
	type CreateLocationInput,
	type OsmStoreLike
} from './create-locations';

/** An OSM store returning the POIs it was seeded with by osm_id (else null). */
function fakeStore(pois: Record<string, StoredPoi>): OsmStoreLike {
	return { getByOsmId: (id) => pois[id] ?? null };
}

/** A store that must never be consulted (every item passes explicit coordinates). */
const noStore = fakeStore({});

/** A minimal StoredPoi; overrides win. addr:* tags feed the address fallback. */
function poi(over: Partial<StoredPoi> & { osm_id: string }): StoredPoi {
	return {
		osm_type: 'node',
		numeric_id: 1,
		name: 'Test POI',
		osm_class: 'amenity',
		suggested_category: 'restaurant',
		cuisine: null,
		latitude: 49.28,
		longitude: -123.12,
		address: null,
		phone: null,
		website: null,
		opening_hours: null,
		address_source: null,
		admin_city: null,
		admin_region: null,
		website_source: null,
		phone_source: null,
		cuisine_source: null,
		overture_id: null,
		overture_distance_m: null,
		diet_markers: [],
		tags_json: '{}',
		region: 'CA',
		...over
	};
}

const ADDR = { street: '1 Test St', city: 'Vancouver', region: 'BC', country: 'CA' };

/** A valid independent-venue input at the given coordinates. */
function loc(name: string, latitude: number, longitude: number): CreateLocationInput {
	return { name, latitude, longitude, ...ADDR };
}

test('idempotency: re-running a batch with an already-created explicit id skips it', async () => {
	const db = freshDb();
	const item: CreateLocationInput = { id: 'loc-1', ...loc('Cafe One', 49.1, -123.1) };

	const first = await createLocationsBatch(db, noStore, [item]);
	expect(first.created).toBe(1);
	expect(first.location_ids).toEqual(['loc-1']);
	expect(first.skipped_existing_ids).toEqual([]);

	// A retry of the same call (e.g. after a partial failure) is a no-op, not a
	// primary-key collision.
	const retry = await createLocationsBatch(db, noStore, [
		item,
		{ id: 'loc-2', ...loc('Cafe Two', 49.2, -123.2) }
	]);
	expect(retry.created).toBe(1);
	expect(retry.location_ids).toEqual(['loc-2']);
	expect(retry.skipped_existing_ids).toEqual(['loc-1']);
	expect(await countLocations(db)).toBe(2);
});

test('skip_invalid=false is all-or-nothing: one invalid row writes nothing', async () => {
	const db = freshDb();
	const items: CreateLocationInput[] = [
		loc('Good', 49.1, -123.1),
		// No coordinates and no osm_id → unresolvable.
		{ name: 'Bad', ...ADDR }
	];

	await expect(createLocationsBatch(db, noStore, items)).rejects.toThrow(
		/1 of 2 item\(s\) are invalid/
	);
	expect(await countLocations(db)).toBe(0);
});

test('skip_invalid=true creates the valid rows and reports the rest per-row', async () => {
	const db = freshDb();
	const items: CreateLocationInput[] = [loc('Good', 49.1, -123.1), { name: 'Bad', ...ADDR }];

	const res = await createLocationsBatch(db, noStore, items, { skipInvalid: true });
	expect(res.created).toBe(1);
	expect(res.skipped_invalid).toHaveLength(1);
	expect(res.skipped_invalid?.[0].name).toBe('Bad');
	expect(res.skipped_invalid?.[0].reason).toMatch(/latitude and longitude are required/);
	expect(await countLocations(db)).toBe(1);
});

test('in-batch coordinate-exact dedup: a repeated point is skipped (existing_id null)', async () => {
	const db = freshDb();
	const res = await createLocationsBatch(db, noStore, [
		loc('First', 49.28, -123.12),
		loc('Second (same spot)', 49.28, -123.12)
	]);
	expect(res.created).toBe(1);
	expect(res.skipped_duplicate_locations).toEqual([
		{ name: 'Second (same spot)', existing_id: null }
	]);
});

test('map coordinate-exact dedup: a point matching a stored venue is skipped with its id', async () => {
	const db = freshDb();
	const seed = await createLocationsBatch(db, noStore, [
		{ id: 'seed-1', ...loc('Already Here', 49.28, -123.12) }
	]);
	expect(seed.created).toBe(1);

	const res = await createLocationsBatch(db, noStore, [loc('Duplicate', 49.28, -123.12)]);
	expect(res.created).toBe(0);
	expect(res.skipped_duplicate_locations).toEqual([{ name: 'Duplicate', existing_id: 'seed-1' }]);
});

test('near-duplicate warning fires for a same-name venue within ~150 m, not beyond', async () => {
	const db = freshDb();
	await createLocationsBatch(db, noStore, [loc('Pizza Place', 49.28, -123.12)]);

	// ~100 m north (0.0009° lat ≈ 100 m) — inside the threshold.
	const near = await createLocationsBatch(db, noStore, [loc('Pizza Place', 49.2809, -123.12)]);
	expect(near.created).toBe(1);
	expect(near.warnings?.some((w) => w.includes('same-name location'))).toBe(true);

	// ~330 m north (0.003° lat) — outside the threshold, no warning.
	const far = await createLocationsBatch(db, noStore, [loc('Pizza Place', 49.283, -123.12)]);
	expect(far.warnings).toBeUndefined();

	// A DIFFERENT name at a near-duplicate distance is not flagged.
	const other = await createLocationsBatch(db, noStore, [loc('Sushi Bar', 49.2809, -123.12)]);
	expect(other.warnings).toBeUndefined();
});

test('osm_id resolves coordinates verbatim from the POI and falls back to its addr:* tags', async () => {
	const db = freshDb();
	const store = fakeStore({
		'node/42': poi({
			osm_id: 'node/42',
			latitude: 45.5017,
			longitude: -73.5673,
			suggested_category: 'cafe',
			tags_json: JSON.stringify({
				'addr:housenumber': '100',
				'addr:street': 'Rue Sainte-Catherine',
				'addr:city': 'Montreal',
				'addr:state': 'QC',
				'addr:postcode': 'H2X 1Z4'
			})
		})
	});

	const res = await createLocationsBatch(db, store, [{ name: 'Cafe OSM', osm_id: 'node/42' }]);
	expect(res.created).toBe(1);
	const stored = await getLocationById(db, res.location_ids[0]);
	expect(stored?.latitude).toBe(45.5017);
	expect(stored?.longitude).toBe(-73.5673);
	expect(stored?.category).toBe('cafe');
	expect(stored?.street).toBe('100 Rue Sainte-Catherine');
	expect(stored?.region).toBe('QC');
});

test('passing latitude/longitude together with osm_id is rejected', async () => {
	const db = freshDb();
	const store = fakeStore({ 'node/42': poi({ osm_id: 'node/42' }) });
	const res = await createLocationsBatch(
		db,
		store,
		[{ name: 'Conflict', osm_id: 'node/42', latitude: 1, longitude: 2 }],
		{ skipInvalid: true }
	);
	expect(res.created).toBe(0);
	expect(res.skipped_invalid?.[0].reason).toMatch(
		/do not pass latitude\/longitude together with osm_id/
	);
});

test('an unknown osm_id is an invalid row, not a crash', async () => {
	const db = freshDb();
	const res = await createLocationsBatch(db, noStore, [{ name: 'Ghost', osm_id: 'node/999' }], {
		skipInvalid: true
	});
	expect(res.created).toBe(0);
	expect(res.skipped_invalid?.[0].reason).toMatch(/No OSM POI "node\/999" in the staging store/);
});

test('osm_id is persisted on the row (durable source identity); manual coords store NULL', async () => {
	const db = freshDb();
	// A chain-branch import (the import_chain path: osm_id + brand/menu link)
	// stamps the same way as an independent osm_id import.
	await insertBrand(db, { id: 'brand-o', name: 'Chain O', website: null, logo_url: null });
	await insertMenu(db, { id: 'menu-o', name: 'Chain O CA', brand_id: 'brand-o', region: 'CA' });
	const addrTags = JSON.stringify({
		'addr:housenumber': '1',
		'addr:street': 'Test St',
		'addr:city': 'Vancouver',
		'addr:state': 'BC'
	});
	const store = fakeStore({
		'node/42': poi({ osm_id: 'node/42', latitude: 49.1, longitude: -123.1, tags_json: addrTags }),
		'node/43': poi({ osm_id: 'node/43', latitude: 49.2, longitude: -123.2, tags_json: addrTags })
	});

	const res = await createLocationsBatch(db, store, [
		{ name: 'Test POI', osm_id: 'node/42' },
		{ name: 'Test POI', osm_id: 'node/43', brand_id: 'brand-o', menu_id: 'menu-o' },
		loc('Manual Venue', 49.3, -123.3)
	]);
	expect(res.created).toBe(3);
	// osm_id is identity metadata, not part of the app-facing Location shape —
	// read the column directly.
	const osmIdOf = (id: string) =>
		db.prepare(`SELECT osm_id FROM locations WHERE id = ?`).bind(id).first<{
			osm_id: string | null;
		}>();
	expect((await osmIdOf(res.location_ids[0]))?.osm_id).toBe('node/42');
	expect((await osmIdOf(res.location_ids[1]))?.osm_id).toBe('node/43');
	expect((await osmIdOf(res.location_ids[2]))?.osm_id).toBeNull();
});

test('moved-node re-import: an already-stamped osm_id is skipped with a warning, never a second row', async () => {
	const db = freshDb();
	const addrTags = JSON.stringify({
		'addr:street': 'Test St',
		'addr:city': 'Vancouver',
		'addr:state': 'BC'
	});
	const first = await createLocationsBatch(
		db,
		fakeStore({
			'node/42': poi({ osm_id: 'node/42', latitude: 49.1, longitude: -123.1, tags_json: addrTags })
		}),
		[{ name: 'Test POI', osm_id: 'node/42' }]
	);
	expect(first.created).toBe(1);

	// A fresh extract in which the node moved far beyond the near-duplicate radius:
	// coordinate-exact dedup can no longer see the stored row, so only the osm_id
	// identity check stands between this re-import and a silent duplicate stamp.
	const moved = fakeStore({
		'node/42': poi({ osm_id: 'node/42', latitude: 49.5, longitude: -123.5, tags_json: addrTags })
	});
	const retry = await createLocationsBatch(db, moved, [{ name: 'Test POI', osm_id: 'node/42' }]);
	expect(retry.created).toBe(0);
	expect(retry.skipped_duplicate_locations).toEqual([
		{ name: 'Test POI', existing_id: first.location_ids[0] }
	]);
	expect(retry.warnings?.join('\n')).toMatch(/OSM node moved since that row was imported/);
	expect(await countLocations(db)).toBe(1);
});

test('inline menu_items require a source and build the private menu', async () => {
	const db = freshDb();
	// No sources → rejected (menu-level provenance rule).
	const missing = await createLocationsBatch(
		db,
		noStore,
		[
			{
				...loc('No Source', 49.1, -123.1),
				menu_items: [{ item_name: 'Soup', tags: ['food'] }]
			}
		],
		{ skipInvalid: true }
	);
	expect(missing.created).toBe(0);
	expect(missing.skipped_invalid?.[0].reason).toMatch(/at least one source link is required/);

	// With a source → the item lands on the venue's private menu.
	const res = await createLocationsBatch(db, noStore, [
		{
			...loc('With Source', 49.1, -123.1),
			sources: [{ url: 'https://example.com/menu' }],
			menu_items: [{ item_name: 'Soup', price: 5, tags: ['food'] }]
		}
	]);
	expect(res.created).toBe(1);
	expect(res.items_created).toBe(1);
	const items = await getFoodByLocation(db, res.location_ids[0]);
	expect(items.map((i) => i.item_name)).toEqual(['Soup']);
});

test('inline menu_items on a chain-linked branch are rejected', async () => {
	const db = freshDb();
	// The brand/menu refs are validated up front, so they must actually exist —
	// the conflict we exercise is menu_items + a chain link, not a bad ref.
	await insertBrand(db, { id: 'brand-x', name: 'Chain X', website: null, logo_url: null });
	await insertMenu(db, { id: 'menu-x', name: 'Chain X CA', brand_id: 'brand-x', region: 'CA' });

	const res = await createLocationsBatch(
		db,
		noStore,
		[
			{
				...loc('Branch', 49.1, -123.1),
				brand_id: 'brand-x',
				menu_id: 'menu-x',
				sources: [{ url: 'https://example.com/menu' }],
				menu_items: [{ item_name: 'Sub', tags: ['food'] }]
			}
		],
		{ skipInvalid: true }
	);
	expect(res.created).toBe(0);
	expect(res.skipped_invalid?.[0].reason).toMatch(/has `menu_items` but is linked to a chain/);
});

// ---------------------------------------------------------------------------
// Opening hours (migration 0027): raw string + derived weekly table
// ---------------------------------------------------------------------------

/** A POI at unique coords with full addr tags and the given opening_hours. */
function hoursPoi(osmId: string, opening_hours: string | null, lat: number): StoredPoi {
	return poi({
		osm_id: osmId,
		latitude: lat,
		longitude: -123.5,
		opening_hours,
		tags_json: JSON.stringify({
			'addr:housenumber': '1',
			'addr:street': 'Main St',
			'addr:city': 'Vancouver',
			'addr:state': 'BC'
		})
	});
}

test('osm_id import carries the POI opening_hours and derives the weekly table', async () => {
	const db = freshDb();
	const store = fakeStore({
		'node/50': hoursPoi('node/50', 'Mo-Fr 08:00-18:00; Sa 09:00-17:00', 49.01)
	});

	const res = await createLocationsBatch(db, store, [{ name: 'Hourly Cafe', osm_id: 'node/50' }]);
	expect(res.created).toBe(1);
	expect(res.warnings).toBeUndefined();
	const stored = await getLocationById(db, res.location_ids[0]);
	expect(stored?.opening_hours).toBe('Mo-Fr 08:00-18:00; Sa 09:00-17:00');
	expect(JSON.parse(stored?.opening_hours_json ?? 'null')).toEqual([
		[[480, 1080]],
		[[480, 1080]],
		[[480, 1080]],
		[[480, 1080]],
		[[480, 1080]],
		[[540, 1020]],
		[]
	]);
});

test('opening_hours: null suppresses the POI hours; a caller string overrides them', async () => {
	const db = freshDb();
	const store = fakeStore({
		'node/51': hoursPoi('node/51', 'Mo-Su 09:00-17:00', 49.02),
		'node/52': hoursPoi('node/52', 'Mo-Su 09:00-17:00', 49.03)
	});

	const res = await createLocationsBatch(db, store, [
		{ name: 'No Hours', osm_id: 'node/51', opening_hours: null },
		{ name: 'Fresher Hours', osm_id: 'node/52', opening_hours: 'Mo-Su 10:00-22:00' }
	]);
	expect(res.created).toBe(2);
	const suppressed = await getLocationById(db, res.location_ids[0]);
	expect(suppressed?.opening_hours).toBeNull();
	expect(suppressed?.opening_hours_json).toBeNull();
	const overridden = await getLocationById(db, res.location_ids[1]);
	expect(overridden?.opening_hours).toBe('Mo-Su 10:00-22:00');
	expect(overridden?.opening_hours_json).toContain('600');
});

test('hours beyond the parsed OSM subset store raw-only, with a warning', async () => {
	const db = freshDb();
	const store = fakeStore({ 'node/53': hoursPoi('node/53', 'Mo-Su sunrise-sunset', 49.04) });

	const res = await createLocationsBatch(db, store, [{ name: 'Sunrise Diner', osm_id: 'node/53' }]);
	expect(res.created).toBe(1);
	expect(res.warnings?.some((w) => w.includes('beyond the parsed OSM subset'))).toBe(true);
	const stored = await getLocationById(db, res.location_ids[0]);
	expect(stored?.opening_hours).toBe('Mo-Su sunrise-sunset');
	expect(stored?.opening_hours_json).toBeNull();
});

test('a manual (non-osm) create normalizes and derives hours too', async () => {
	const db = freshDb();
	const res = await createLocationsBatch(db, noStore, [
		{ ...loc('Manual Hours', 49.05, -123.6), opening_hours: 'Tu–Su 17:00–23:00' }
	]);
	expect(res.created).toBe(1);
	const stored = await getLocationById(db, res.location_ids[0]);
	// en-dashes normalized on write; derived table present
	expect(stored?.opening_hours).toBe('Tu-Su 17:00-23:00');
	expect(stored?.opening_hours_json).not.toBeNull();
});
