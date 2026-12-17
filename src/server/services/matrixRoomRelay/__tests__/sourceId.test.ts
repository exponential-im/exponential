import { describe, it, expect } from "vitest";
import { parseRoomActionSourceId, roomActionSourceId } from "../sourceId";

describe("roomActionSourceId", () => {
  it.each(["$root", "$old-style:syntro.fi"])("reads its parts back for the event %s", (threadRootEventId) => {
    const key = { roomId: "!team:syntro.fi", threadRootEventId, assistantId: "asst-1", scopeId: "proj-1" };
    expect(parseRoomActionSourceId(roomActionSourceId(key))).toEqual(key);
  });

  it("reads its parts back for a room id with no server in it (room version 12)", () => {
    const key = { roomId: "!31hneApxJ_1o-63DmFrpeq", threadRootEventId: "$root", assistantId: "asst-1", scopeId: "proj-1" };
    expect(parseRoomActionSourceId(roomActionSourceId(key))).toEqual(key);
  });

  it("reads nothing from another kind of source id", () => {
    expect(parseRoomActionSourceId("abc")).toBeNull();
    expect(parseRoomActionSourceId("a:b:c:d")).toBeNull();
  });
});
