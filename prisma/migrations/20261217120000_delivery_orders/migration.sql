-- CreateEnum
CREATE TYPE "DeliveryOrderStatus" AS ENUM ('PENDING', 'DELIVERED', 'CANCELLED');

-- CreateTable
CREATE TABLE "delivery_orders" (
    "id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "orderNo" TEXT NOT NULL,
    "status" "DeliveryOrderStatus" NOT NULL DEFAULT 'PENDING',
    "customerId" TEXT NOT NULL,
    "assignedToId" TEXT,
    "deliveryDate" DATE NOT NULL,
    "slotFrom" TEXT,
    "slotTo" TEXT,
    "note" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "deliveredById" TEXT,
    "cancelReason" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "invoiceId" TEXT,
    "companyId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "delivery_orders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_order_items" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unitPrice" DOUBLE PRECISION NOT NULL,
    "companyId" TEXT NOT NULL,

    CONSTRAINT "delivery_order_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "delivery_orders_invoiceId_key" ON "delivery_orders"("invoiceId");

-- CreateIndex
CREATE INDEX "delivery_orders_companyId_deliveryDate_idx" ON "delivery_orders"("companyId", "deliveryDate");

-- CreateIndex
CREATE INDEX "delivery_orders_companyId_status_deliveryDate_idx" ON "delivery_orders"("companyId", "status", "deliveryDate");

-- CreateIndex
CREATE INDEX "delivery_orders_assignedToId_deliveryDate_idx" ON "delivery_orders"("assignedToId", "deliveryDate");

-- CreateIndex
CREATE INDEX "delivery_orders_customerId_idx" ON "delivery_orders"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_orders_companyId_seq_key" ON "delivery_orders"("companyId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_orders_companyId_orderNo_key" ON "delivery_orders"("companyId", "orderNo");

-- CreateIndex
CREATE INDEX "delivery_order_items_orderId_idx" ON "delivery_order_items"("orderId");

-- CreateIndex
CREATE INDEX "delivery_order_items_productId_idx" ON "delivery_order_items"("productId");

-- AddForeignKey
ALTER TABLE "delivery_orders" ADD CONSTRAINT "delivery_orders_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_orders" ADD CONSTRAINT "delivery_orders_assignedToId_fkey" FOREIGN KEY ("assignedToId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_orders" ADD CONSTRAINT "delivery_orders_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_orders" ADD CONSTRAINT "delivery_orders_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_orders" ADD CONSTRAINT "delivery_orders_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_order_items" ADD CONSTRAINT "delivery_order_items_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "delivery_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "delivery_order_items" ADD CONSTRAINT "delivery_order_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

