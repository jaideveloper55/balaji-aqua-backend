-- Returnable jars: which products come in one, and how many each customer has now.
ALTER TABLE "customers" ADD COLUMN "jarsHeld" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "products" ADD COLUMN "isJar" BOOLEAN NOT NULL DEFAULT false;
