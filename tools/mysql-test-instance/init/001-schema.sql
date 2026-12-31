-- EIP 首期受控测试实例：合成数据 Schema（P2 MySQL Connector 验收用）
-- 库：boss_agent_inventory；实体覆盖 Ontology 示例模型：Product / Warehouse / Inventory
USE boss_agent_inventory;

CREATE TABLE warehouse (
  id          VARCHAR(32) NOT NULL PRIMARY KEY,
  code        VARCHAR(16) NOT NULL UNIQUE,
  name        VARCHAR(64) NOT NULL,
  region_code VARCHAR(16) NOT NULL,
  created_at  DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE product (
  id           VARCHAR(32) NOT NULL PRIMARY KEY,
  sku          VARCHAR(32) NOT NULL UNIQUE,
  name         VARCHAR(128) NOT NULL,
  category     VARCHAR(32) NOT NULL,
  unit_price   DECIMAL(12,2) NOT NULL,
  status       ENUM('active','discontinued') NOT NULL DEFAULT 'active',
  created_at   DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE inventory (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  product_id    VARCHAR(32) NOT NULL,
  warehouse_id  VARCHAR(32) NOT NULL,
  quantity      INT UNSIGNED NOT NULL DEFAULT 0,
  reserved_qty  INT UNSIGNED NOT NULL DEFAULT 0,
  updated_at    DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_inv_product  FOREIGN KEY (product_id)   REFERENCES product(id),
  CONSTRAINT fk_inv_warehouse FOREIGN KEY (warehouse_id) REFERENCES warehouse(id),
  UNIQUE KEY uq_inv (product_id, warehouse_id)
) ENGINE=InnoDB;

CREATE TABLE inventory_log (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  inventory_id  BIGINT UNSIGNED NOT NULL,
  delta         INT NOT NULL,
  reason        ENUM('receipt','shipment','adjustment') NOT NULL,
  logged_at     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_log_inv FOREIGN KEY (inventory_id) REFERENCES inventory(id)
) ENGINE=InnoDB;

INSERT INTO warehouse (id, code, name, region_code) VALUES
  ('wh-001', 'SH01', '上海一号仓', 'east'),
  ('wh-002', 'BJ01', '北京一号仓', 'north'),
  ('wh-003', 'SZ01', '深圳一号仓', 'south');

INSERT INTO product (id, sku, name, category, unit_price, status) VALUES
  ('p-1001', 'SKU-M-1001', '工业传感器 A1', 'sensor',    299.00, 'active'),
  ('p-1002', 'SKU-M-1002', '工业传感器 A2', 'sensor',    459.00, 'active'),
  ('p-2001', 'SKU-C-2001', '控制器 C1',     'control',  1299.00, 'active'),
  ('p-3001', 'SKU-L-3001', '线缆 L1',       'cable',      29.90, 'active'),
  ('p-9001', 'SKU-X-9001', '停产件 X1',     'legacy',    199.00, 'discontinued');

INSERT INTO inventory (product_id, warehouse_id, quantity, reserved_qty) VALUES
  ('p-1001', 'wh-001', 120, 10),
  ('p-1001', 'wh-002',  60,  0),
  ('p-1002', 'wh-001',  45,  5),
  ('p-2001', 'wh-003',   8,  2),
  ('p-3001', 'wh-001', 500, 50),
  ('p-3001', 'wh-002', 300,  0),
  ('p-9001', 'wh-002',  15,  0);

INSERT INTO inventory_log (inventory_id, delta, reason) VALUES
  (1, 200, 'receipt'), (1, -80, 'shipment'), (1, 10, 'adjustment'),
  (2,  60, 'receipt'), (3,  50, 'receipt'),  (3, -5, 'shipment'),
  (4,  10, 'receipt'), (4,  -2, 'shipment'),
  (5, 600, 'receipt'), (5, -100, 'shipment'), (6, 300, 'receipt'),
  (7,  15, 'receipt');

-- EIP P7：产品×区域集成视图。product 表无 region_code（区域在 warehouse 上），
-- 语义层的 scope 下推列必须是查询对象的物理列——实体映射指向本视图，
-- 区域过滤（WHERE "region_code" IN (...)）即可作用在产品查询上。
-- 注意：v_product_region 只含有库存行的产品（JOIN inventory）；p-9001（停产无库存）不出现。
CREATE OR REPLACE VIEW v_product_region AS
SELECT p.*, w.region_code
FROM product p
JOIN inventory i ON i.product_id = p.id
JOIN warehouse w ON w.id = i.warehouse_id;
