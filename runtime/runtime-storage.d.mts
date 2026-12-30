import type { Stats } from "node:fs";

/** Validate a regular path and its owner-only mode or ACL, checking again if it was replaced. */
export function privatePath(path: string, directory?: boolean, retries?: number): Stats;

/** Read a bounded private JSON file, starting over up to `retries` times if it was replaced. */
export function readRuntimeJSON(path: string, limit?: number, retries?: number): unknown;

/** Write a new user-owned file on Windows; an existing or swapped one is refused. */
export function writeNewPrivateFile(path: string, text: string): void;

/** Create one owner-private directory or validate an existing one. */
export function ensurePrivateDirectory(path: string): void;

/** The installer's and doctor's line naming what native Windows doesn't have yet. */
export const WINDOWS_UNAVAILABLE: string;

/** The error for a path the Windows reader checked and refused. */
export function privateStorageRefusal(path: string): Error;

/** That error's text for the person, or undefined for any other failure. */
export function privateStorageRefusalText(error: unknown): string | undefined;

/** Register the reader from the exact pinned Windows analyzer. */
export function setWindowsPrivatePathHelper(reader: string): void;
