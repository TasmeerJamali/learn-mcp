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
    }`;
