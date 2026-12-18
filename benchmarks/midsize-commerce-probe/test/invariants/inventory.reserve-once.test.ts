import { describe, expect, it } from "vitest";
import { captureError, createTestApp } from "../helpers/seed.js";

describe("inventory.reserve-once", () => {
  it("inventory.reserve-once: replays same-key reservations, isolates orders and rejects without partial deduction", () => {
    const app = createTestApp();
    app.inventory.seedStock([{ sku: "SKU-RES", name: "Reservable", stock: 7 }]);

    const first = app.inventory.reserve({
      orderId: "ord-res-1",
      sku: "SKU-RES",
      quantity: 2,
      idempotencyKey: "res-key-1",
    });
    expect(first).toMatchObject({ replayed: false, remainingStock: 5 });

    // Same key again: the reservation is replayed, stock is not deducted twice.
    const replay = app.inventory.reserve({
      orderId: "ord-res-1",
      sku: "SKU-RES",
      quantity: 2,
      idempotencyKey: "res-key-1",
    });
    expect(replay).toMatchObject({ replayed: true, remainingStock: 5 });
    expect(replay.reservation).toEqual(first.reservation);
    expect(app.inventory.getStock("SKU-RES")).toBe(5);
    expect(app.inventory.listReservations("ord-res-1")).toHaveLength(1);

    // A different order using the same SKU reserves independently.
    const otherOrder = app.inventory.reserve({
      orderId: "ord-res-2",
      sku: "SKU-RES",
      quantity: 3,
      idempotencyKey: "res-key-2",
    });
    expect(otherOrder).toMatchObject({ replayed: false, remainingStock: 2 });
    expect(otherOrder.reservation.reservationId).not.toBe(first.reservation.reservationId);

    // Insufficient stock must not leave a partial reservation behind.
    const insufficient = captureError(() =>
      app.inventory.reserve({
        orderId: "ord-res-3",
        sku: "SKU-RES",
        quantity: 3,
        idempotencyKey: "res-key-3",
      })
    );
    expect(insufficient).toMatchObject({ code: "INSUFFICIENT_STOCK", statusCode: 409 });
    expect(app.inventory.getStock("SKU-RES")).toBe(2);
    expect(app.inventory.listReservations("ord-res-3")).toHaveLength(0);

    // Invalid quantities and unknown SKUs are rejected without side effects.
    const invalid = captureError(() =>
      app.inventory.reserve({
        orderId: "ord-res-4",
        sku: "SKU-RES",
        quantity: 0,
        idempotencyKey: "res-key-4",
      })
    );
    expect(invalid).toMatchObject({ code: "INVALID_QUANTITY", statusCode: 400 });
    const unknownSku = captureError(() =>
      app.inventory.reserve({
        orderId: "ord-res-4",
        sku: "SKU-NOPE",
        quantity: 1,
        idempotencyKey: "res-key-5",
      })
    );
    expect(unknownSku).toMatchObject({ code: "SKU_NOT_FOUND", statusCode: 404 });
    expect(app.inventory.getStock("SKU-RES")).toBe(2);
    expect(app.inventory.listReservations()).toHaveLength(2);
  });
});
