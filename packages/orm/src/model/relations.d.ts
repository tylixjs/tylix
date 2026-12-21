import type { Model } from "./Model.js";

type ModelClass = typeof Model;
type Target = ModelClass | (() => ModelClass);

export interface Relation {
    readonly kind: "hasMany" | "hasOne" | "belongsTo";
    readonly target: Target;
    readonly foreignKey: string;
    readonly localKey?: string;
    readonly ownerKey?: string;
}

/** Each parent row gets the rows of `target` whose `foreignKey` is its `localKey` (default "id"). */
export declare function hasMany(target: Target, foreignKey: string, localKey?: string): Relation;
/** Like hasMany(), but one row (the first) or null. */
export declare function hasOne(target: Target, foreignKey: string, localKey?: string): Relation;
/** Each row gets the `target` row whose `ownerKey` (default "id") is its `foreignKey`, or null. */
export declare function belongsTo(target: Target, foreignKey: string, ownerKey?: string): Relation;
/** Loads relations ("comments", "comments.author") onto rows of `model`, one query per relation. */
export declare function loadRelations<R>(model: ModelClass, rows: R, paths: string[]): Promise<R>;
