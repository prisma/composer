import * as Context from 'effect/Context';
import * as Data from 'effect/Data';

/** Where the region a deploy asks for was set, as the error that refuses the region names it. */
export interface RegionSetting {
  /** The setting's name, as the subject of "asks for". */
  readonly name: string;
  /** How to deploy without it, as whole sentences. */
  readonly withoutIt: string;
}

export const RegionSetting = Context.Reference<RegionSetting>('PrismaComposer/RegionSetting', {
  defaultValue: () => ({
    name: 'its declaration',
    withoutIt: 'Leave the region out: everything that exists then keeps its region.',
  }),
});

export class RegionRefused extends Data.TaggedError('RegionRefused')<{
  readonly message: string;
}> {}

/** Why a deploy can't give a live database or service the region it was asked for, and how to go on. */
export const regionRefused = (
  setting: RegionSetting,
  resource: {
    readonly kind: 'database' | 'service';
    readonly address: string;
    readonly region: string;
    readonly requested: string;
    /** Whether the deploy is still planning, so nothing has changed yet. */
    readonly planning: boolean;
  },
) =>
  new RegionRefused({
    message: `The ${resource.kind} '${resource.address}' is in region '${resource.region}', but ${setting.name} asks for '${resource.requested}'. A ${resource.kind} can't move to another region${resource.planning ? ', so the deploy stopped before it changed anything' : ''}. ${setting.withoutIt}`,
  });
