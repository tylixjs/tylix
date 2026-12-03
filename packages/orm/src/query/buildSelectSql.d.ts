import type { QueryDescriptor } from './types.js';

export interface BuiltSelect {
    sql: string;
    params: unknown[];
}

export declare function buildSelectSql(
    table: string,
    descriptor?: QueryDescriptor
): BuiltSelect;

/** SELECT COUNT(*) AS count with the descriptor's conditions (and its limit/offset, through a subquery). */
export declare function buildCountSql(
    table: string,
    descriptor?: QueryDescriptor,
    options?: { likeOperator?: 'LIKE' | 'ILIKE' }
): BuiltSelect;

/** DELETE FROM table WHERE ... (at least one condition required). */
export declare function buildDeleteSql(
    table: string,
    descriptor?: QueryDescriptor,
    options?: { likeOperator?: 'LIKE' | 'ILIKE' }
): BuiltSelect;
