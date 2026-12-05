/**
 * The sales schema as a Mermaid ER diagram: served as a resource, and the
 * same diagram is in NOTES.md. A test checks that every table and foreign key
 * in it exists in the migrated database, so it can't quietly drift.
 */
export const SALES_ER_DIAGRAM = `erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "is sold as"
    policy_documents ||--|{ policy_passages : "is split into"

    categories {
        text org_id PK "company"
        integer category_id PK
        text name UK "unique per company"
    }
    products {
        text org_id PK, FK "company"
        integer product_id PK
        integer category_id FK
        text name UK "unique per company"
        numeric list_price "today's price"
        text sku UK "product code, unique per company"
        text description
        vector description_embedding "1,024 numbers"
    }
    customers {
        text org_id PK "company"
        integer customer_id PK
        text name
        text email UK "lowercase, unique per company"
        text city "stored once"
    }
    orders {
        text org_id PK, FK "company"
        integer order_id PK
        text order_no UK "unique per company"
        integer customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK "company"
        integer order_id PK, FK
        smallint line_no PK
        integer product_id FK
        integer quantity "more than 0"
        numeric unit_price "copy on purpose: price at the sale"
    }
    policy_documents {
        text org_id PK "company"
        text document_id PK
        text title
    }
    policy_passages {
        text org_id PK, FK "company"
        text document_id PK, FK
        smallint line PK "the rule number"
        text content "one rule"
        vector embedding "1,024 numbers"
    }`;
