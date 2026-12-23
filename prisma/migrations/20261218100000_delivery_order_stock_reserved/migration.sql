-- Pending delivery orders now hold their items in products.reserved.
-- Existing orders default to false: they never reserved anything, so they must not release it.
ALTER TABLE "delivery_orders" ADD COLUMN "stockReserved" BOOLEAN NOT NULL DEFAULT false;
