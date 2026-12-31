CREATE SCHEMA erp;
CREATE TABLE erp.products (id integer PRIMARY KEY, name text NOT NULL);
CREATE TABLE erp.orders (id integer PRIMARY KEY, product_id integer REFERENCES erp.products(id));
INSERT INTO erp.products VALUES (1, 'Sample');
INSERT INTO erp.orders VALUES (1, 1);
