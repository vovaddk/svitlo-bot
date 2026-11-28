import type { RegionInfo } from "../domain/model.ts";
import { cherkasyProvider } from "./cherkasy.ts";
import { khmelnytskyiProvider } from "./khmelnytskyi.ts";
import { loeProvider } from "./loe.ts";
import type { ProviderAdapter } from "./types.ts";
import { yasnoProvider } from "./yasno.ts";

export const PROVIDERS: readonly ProviderAdapter[] = [yasnoProvider, loeProvider, khmelnytskyiProvider, cherkasyProvider];

export const REGIONS: readonly RegionInfo[] = PROVIDERS.flatMap((p) => p.regions);

export function findRegion(id: string): RegionInfo | undefined {
  return REGIONS.find((r) => r.id === id);
}

export function providerOf(regionId: string): ProviderAdapter | undefined {
  const region = findRegion(regionId);
  return region && PROVIDERS.find((p) => p.id === region.providerId);
}
