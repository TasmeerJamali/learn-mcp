-- One membership per person per company. Better Auth's schema doesn't enforce it,
-- and a duplicate row would keep someone's access after one copy is removed.
-- Written by hand (not generated): Better Auth doesn't ask for this index.
CREATE UNIQUE INDEX IF NOT EXISTS "member_organizationId_userId_uidx" ON "member" ("organizationId", "userId");
