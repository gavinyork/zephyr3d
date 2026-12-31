import type { NavMeshArea } from '@zephyr3d/scene';
import { ALL_FLAGS, getAreaNames, getNameFlag, GROUND_FLAG, MAX_AREA_ID } from './areas';
import { QueryFilter, Raw } from './recast_bundle';

/** What kinds of ground and links cost someone, by name; infinite for those to keep off. */
export type AreaCosts = Readonly<Record<string, number>>;

/** Least cost of anything */
const MIN_COST = 0.01;

/** What a search on a nav mesh counts with. */
export interface NavFilter {
  /** On the ground alone */
  readonly ground: QueryFilter;
  /** On the ground and over links */
  readonly ways: QueryFilter;
  /** The same for all who find the ground the same */
  readonly groundKey: string;
}

/** Kinds of ground or links with their numbers and flags. */
class Prices {
  private readonly _areas: readonly NavMeshArea[];
  private readonly _names: readonly string[];
  constructor(areas: readonly NavMeshArea[]) {
    this._areas = areas;
    this._names = getAreaNames(areas);
  }
  /** Tells those apart for whom something in it costs another price */
  key(costs: AreaCosts | undefined) {
    return costs
      ? this._names
          .filter((name) => costs[name] >= 0)
          .map((name) => `${JSON.stringify(name)}:${costs[name]}`)
          .join()
      : '';
  }
  /** Has a filter let through what has any of some flags, at these prices */
  apply(filter: QueryFilter, includeFlags: number, costs: AreaCosts | undefined) {
    let exclude = 0;
    const paid = this._areas.map(({ name, cost }) => {
      const own = name !== '' && costs ? costs[name] : undefined;
      if (own === Infinity) {
        exclude |= getNameFlag(this._names, name);
        return Infinity;
      }
      return Math.max(MIN_COST, own! >= 0 ? own! : cost);
    });
    // Detour counts on nothing costing less than its length; what matters is only what costs more than
    // something else
    const least = Math.min(1, ...paid);
    filter.includeFlags = includeFlags;
    filter.excludeFlags = exclude;
    for (let i = 0; i <= MAX_AREA_ID; i++) {
      const cost = i === 0 || i > paid.length ? 1 : paid[i - 1];
      filter.setAreaCost(i, cost === Infinity ? 1 : cost / least);
    }
  }
}

/** The filters for all who search a nav mesh, by what its kinds of ground and links cost them. */
export class NavFilters {
  private readonly _ground: Prices;
  private _all: Prices;
  private readonly _filters: Map<string, NavFilter>;
  /** The kinds of ground, numbered from 1 */
  private readonly _areas: readonly NavMeshArea[];
  constructor(areas: readonly NavMeshArea[]) {
    this._areas = areas;
    this._ground = new Prices(areas);
    this._all = this._ground;
    this._filters = new Map();
  }
  /** Sets the kinds of links there are, whose numbers go on from those of the ground. */
  setLinkKinds(kinds: readonly NavMeshArea[]) {
    this._all = new Prices([...this._areas, ...kinds]);
    this.destroy();
  }
  get(costs?: AreaCosts): NavFilter {
    const key = this._all.key(costs);
    let filter = this._filters.get(key);
    if (!filter) {
      filter = { ground: new QueryFilter(), ways: new QueryFilter(), groundKey: this._ground.key(costs) };
      this.applyGround(filter.ground, costs);
      this._all.apply(filter.ways, ALL_FLAGS, costs);
      this._filters.set(key, filter);
    }
    return filter;
  }
  /** Sets up a filter for the ground alone. */
  applyGround(filter: QueryFilter, costs?: AreaCosts) {
    this._ground.apply(filter, GROUND_FLAG, costs);
  }
  /** Lets go of the filters given out */
  destroy() {
    for (const { ground, ways } of this._filters.values()) {
      Raw.destroy(ground.raw);
      Raw.destroy(ways.raw);
    }
    this._filters.clear();
  }
}
