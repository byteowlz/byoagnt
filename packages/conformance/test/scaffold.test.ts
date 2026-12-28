import { expect, test } from "bun:test";
import manifest from "../../../package.json";

test("workspace is private", () => expect(manifest.private).toBe(true));
