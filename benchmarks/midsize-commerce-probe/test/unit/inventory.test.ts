import { describe, expect, it } from "vitest";
import { captureError, createTestApp } from "../helpers/seed.js";

describe("inventory service", () => {
  it("seeds stock and lists items sorted by SKU", () => {
    const app = createTestApp();
    app.inventory.seedStock([
      { sku: "SKU-Z", name: "Zed", stock: 3 },
      { sku: "SKU-A", name: "Alpha", stock: 7 },
    ]);
    expect(app.inventory.listItems()).toEqual([
      { sku: "SKU-A", name: "Alpha", stock: 7 },
      { sku: "SKU-Z", name: "Zed", stock: 3 },
    ]);
    expect(app.inventory.getStock("SKU-A")).toBe(7);
    expect(app.inventory.findItem("SKU-MISSING")).toBeUndefined();
    expect(captureError(() => app.inventory.getStock("SKU-MISSING"))).toMatchObject({
      code: "SKU_NOT_FOUND",
      statusCode: 404,
    });
  });

  it("reserves stock and replays the same idempotency key without deducting twice", () => {
    const app = createTestApp();
    app.inventory.seedStock([{ sku: "SKU-I", name: "Item", stock: 5 }]);
    const first = app.inventory.reserve({
      orderId: "ord-inv-1",
      sku: "SKU-I",
      quantity: 2,
      idempotencyKey: "inv-key-1",
    });
    expect(first).toMatchObject({ replayed: false, remainingStock: 3 });
    expect(first.reservation).toMatchObject({
      orderId: "ord-inv-1",
      sku: "SKU-I",
      quantity: 2,
      idempotencyKey: "inv-key-1",
      status: "RESERVED",
    });
    const replay = app.inventory.reserve({
      orderId: "ord-inv-1",
      sku: "SKU-I",
      quantity: 2,
      idempotencyKey: "inv-key-1",
    });
    expect(replay).toMatchObject({ replayed: true, remainingStock: 3 });
    expect(replay.reservation).toEqual(first.reservation);
    expect(app.inventory.getStock("SKU-I")).toBe(3);
    expect(app.inventory.listReservations("ord-inv-1")).toHaveLength(1);
  });

  it("keeps reservations for different orders independent on the same SKU", () => {
    const app = createTestApp();
    app.inventory.seedStock([{ sku: "SKU-SHARED", name: "Shared", stock: 6 }]);
    const first = app.inventory.reserve({
      orderId: "ord-inv-2",
      sku: "SKU-SHARED",
      quantity: 2,
      idempotencyKey: "inv-key-2",
    });
    const second = app.inventory.reserve({
      orderId: "ord-inv-3",
      sku: "SKU-SHARED",
      quantity: 3,
      idempotencyKey: "inv-key-3",
    });
    expect(first.remainingStock).toBe(4);
    expect(second).toMatchObject({ replayed: false, remainingStock: 1 });
    expect(second.reservation.reservationId).not.toBe(first.reservation.reservationId);
    expect(app.inventory.listReservations()).toHaveLength(2);
    expect(app.inventory.getStock("SKU-SHARED")).toBe(1);
  });

  it("rejects insufficient stock and invalid quantities without partial deduction", () => {
    const app = createTestApp();
    app.inventory.seedStock([{ sku: "SKU-LOW", name: "Low", stock: 2 }]);
    const insufficient = captureError(() =>
      app.inventory.reserve({
        orderId: "ord-inv-4",
        sku: "SKU-LOW",
        quantity: 3,
        idempotencyKey: "inv-key-4",
      })
    );
    expect(insufficient).toMatchObject({ code: "INSUFFICIENT_STOCK", statusCode: 409 });
    expect(app.inventory.getStock("SKU-LOW")).toBe(2);
    expect(app.inventory.listReservations()).toHaveLength(0);

    const zero = captureError(() =>
      app.inventory.reserve({
        orderId: "ord-inv-4",
        sku: "SKU-LOW",
        quantity: 0,
        idempotencyKey: "inv-key-5",
      })
    );
    expect(zero).toMatchObject({ code: "INVALID_QUANTITY", statusCode: 400 });

    const unknownSku = captureError(() =>
      app.inventory.reserve({
        orderId: "ord-inv-4",
        sku: "SKU-NOPE",
        quantity: 1,
        idempotencyKey: "inv-key-6",
      })
    );
    expect(unknownSku).toMatchObject({ code: "SKU_NOT_FOUND", statusCode: 404 });
    expect(app.inventory.getStock("SKU-LOW")).toBe(2);
    expect(app.inventory.listReservations()).toHaveLength(0);
  });

  it("returns stock on restock and records the movement", () => {
    const app = createTestApp();
    app.inventory.seedStock([{ sku: "SKU-R", name: "Returnable", stock: 4 }]);
    const reservation = app.inventory.reserve({
      orderId: "ord-inv-5",
      sku: "SKU-R",
      quantity: 2,
      idempotencyKey: "inv-key-7",
    });
    expect(reservation.remainingStock).toBe(2);
    const restock = app.inventory.restock({
      refundId: "rf-unit-1",
      orderId: "ord-inv-5",
      sku: "SKU-R",
      quantity: 2,
    });
    expect(restock).toMatchObject({ replayed: false, remainingStock: 4 });
    expect(restock.restock).toMatchObject({
      refundId: "rf-unit-1",
      orderId: "ord-inv-5",
      sku: "SKU-R",
      quantity: 2,
    });
    expect(app.inventory.getStock("SKU-R")).toBe(4);
    expect(app.inventory.listRestocks("rf-unit-1")).toHaveLength(1);
    expect(app.inventory.listReservations("ord-inv-5")[0]?.status).toBe("RESTOCKED");
  });
});
