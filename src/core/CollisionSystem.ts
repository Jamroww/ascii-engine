import type { CircleCollider } from './types';

const CELL_SIZE = 4.0;
const INV_CELL_SIZE = 1 / CELL_SIZE;

/** Pack integer grid cell `(cx, cy)` into a unique 32-bit key (supports +/- 32,767 cells). */
function cellKey(cx: number, cy: number): number {
  return ((cx + 32768) << 16) | ((cy + 32768) & 0xffff);
}

export class CollisionSystem {
  private readonly colliders: CircleCollider[] = [];
  private readonly grid = new Map<number, CircleCollider[]>();
  private gridDirty = false;
  private maxColliderRadius = 0;

  add(collider: CircleCollider): void {
    this.colliders.push(collider);
    if (collider.radius > this.maxColliderRadius) this.maxColliderRadius = collider.radius;
    this.gridDirty = true;
  }

  addMany(colliders: CircleCollider[]): void {
    for (let i = 0; i < colliders.length; i++) {
      const c = colliders[i];
      this.colliders.push(c);
      if (c.radius > this.maxColliderRadius) this.maxColliderRadius = c.radius;
    }
    if (colliders.length > 0) this.gridDirty = true;
  }

  clear(): void {
    this.colliders.length = 0;
    this.grid.clear();
    this.maxColliderRadius = 0;
    this.gridDirty = false;
  }

  get count(): number {
    return this.colliders.length;
  }

  /** Read-only snapshot of the registered colliders (used by the editor overlay). */
  getAll(): CircleCollider[] {
    return [...this.colliders];
  }

  private rebuildGrid(): void {
    this.grid.clear();
    const list = this.colliders;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const cx = Math.floor(c.x * INV_CELL_SIZE);
      const cy = Math.floor(c.y * INV_CELL_SIZE);
      const key = cellKey(cx, cy);
      let bucket = this.grid.get(key);
      if (!bucket) {
        bucket = [];
        this.grid.set(key, bucket);
      }
      bucket.push(c);
    }
    this.gridDirty = false;
  }

  /**
   * Push a moving circle out of every overlapping collider using a 2D spatial
   * hash grid (O(1) local neighborhood lookup, zero per-call heap allocations).
   */
  resolve(pos: { x: number; y: number }, radius: number, passes = 2): void {
    if (this.colliders.length === 0) return;
    if (this.gridDirty) this.rebuildGrid();

    const searchPad = radius + this.maxColliderRadius;

    for (let pass = 0; pass < passes; pass++) {
      const minCx = Math.floor((pos.x - searchPad) * INV_CELL_SIZE);
      const maxCx = Math.floor((pos.x + searchPad) * INV_CELL_SIZE);
      const minCy = Math.floor((pos.y - searchPad) * INV_CELL_SIZE);
      const maxCy = Math.floor((pos.y + searchPad) * INV_CELL_SIZE);

      for (let cy = minCy; cy <= maxCy; cy++) {
        for (let cx = minCx; cx <= maxCx; cx++) {
          const bucket = this.grid.get(cellKey(cx, cy));
          if (!bucket) continue;

          for (let i = 0; i < bucket.length; i++) {
            const c = bucket[i];
            const dx = pos.x - c.x;
            const dy = pos.y - c.y;
            const minDist = c.radius + radius;
            const distSq = dx * dx + dy * dy;
            if (distSq >= minDist * minDist) continue;

            const dist = Math.sqrt(distSq);
            if (dist < 1e-5) {
              pos.y = c.y + minDist;
              continue;
            }

            const invDist = 1 / dist;
            pos.x = c.x + dx * invDist * minDist;
            pos.y = c.y + dy * invDist * minDist;
          }
        }
      }
    }
  }
}
