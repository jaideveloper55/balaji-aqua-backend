-- Carts are unposted bills. Leave issued invoices and booked events unchanged.
UPDATE carts AS c
SET "gstRate" = 5,
    cgst = CASE WHEN "gstEnabled" THEN round(greatest(0, subtotal::numeric - discount::numeric) * 0.025, 2) ELSE 0 END,
    sgst = CASE WHEN "gstEnabled" THEN round(greatest(0, subtotal::numeric - discount::numeric) * 0.025, 2) ELSE 0 END,
    "totalAmount" = round(greatest(0, subtotal::numeric - discount::numeric) * CASE WHEN "gstEnabled" THEN 1.05 ELSE 1 END, 2),
    "updatedAt" = CURRENT_TIMESTAMP
FROM companies
WHERE companies.id = c."companyId" AND companies.type = 'WATER_PLANT' AND c."gstRate" <> 5;

UPDATE products AS p
SET "gstRate" = 5, "updatedAt" = CURRENT_TIMESTAMP
FROM companies
WHERE companies.id = p."companyId" AND companies.type = 'WATER_PLANT'
  AND p."isSellable" AND p."gstRate" <> 5;
