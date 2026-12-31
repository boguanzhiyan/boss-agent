-- W3 第二数据集：零售/电商订单库（MySQL 8.0，库名 retail）
-- 刻意贴近真实企业库：
--   * 不写任何 FOREIGN KEY 约束（关系只能从数据 + 命名推断）
--   * 命名混用 camelCase / snake_case / PascalCase
--   * 三种主键策略混用：自增 id、自然键、char(36) UUID、复合键
--   * 业务键（orderNo/memberNo/couponCode）多数是 UNIQUE 而不是主键
--   * 含空表、稀疏可选引用、孤儿键、值域巧合、指向本库不存在维度的列
SET NAMES utf8mb4;

DROP TABLE IF EXISTS LegacyCustomerRef;
DROP TABLE IF EXISTS audit_events;
DROP TABLE IF EXISTS coupon_redemptions;
DROP TABLE IF EXISTS coupons;
DROP TABLE IF EXISTS payments;
DROP TABLE IF EXISTS returns;
DROP TABLE IF EXISTS return_reasons;
DROP TABLE IF EXISTS shipments;
DROP TABLE IF EXISTS carriers;
DROP TABLE IF EXISTS sku_stocks;
DROP TABLE IF EXISTS warehouses;
DROP TABLE IF EXISTS order_items;
DROP TABLE IF EXISTS orders;
DROP TABLE IF EXISTS products;
DROP TABLE IF EXISTS product_categories;
DROP TABLE IF EXISTS member_levels;
DROP TABLE IF EXISTS members;

CREATE TABLE members (
  id            BIGINT NOT NULL AUTO_INCREMENT,
  memberNo      CHAR(12) NOT NULL,
  nickname      VARCHAR(40) NOT NULL,
  member_level_id CHAR(4) NULL,            -- snake_case：意图指向 member_levels（稀疏）
  referrerMemberId BIGINT NULL,            -- 自引用（推荐人）
  joinedAt      DATETIME NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_members_no (memberNo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE member_levels (
  levelCode  CHAR(4) NOT NULL,
  levelName  VARCHAR(20) NOT NULL,
  minPoints  INT NOT NULL,
  PRIMARY KEY (levelCode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE product_categories (
  categoryCode CHAR(4) NOT NULL,
  categoryName VARCHAR(30) NOT NULL,
  parentCode   CHAR(4) NULL,               -- 自引用（父类目），本库最大类目两行、其余为空
  PRIMARY KEY (categoryCode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE products (
  sku           CHAR(16) NOT NULL,
  productName   VARCHAR(60) NOT NULL,
  categoryCode  CHAR(4) NOT NULL,
  listPrice     DECIMAL(10,2) NOT NULL,
  supplierId    CHAR(8) NULL,              -- 指向本库不存在的供应商主数据
  PRIMARY KEY (sku)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE warehouses (
  warehouseCode CHAR(6) NOT NULL,
  warehouseName VARCHAR(30) NOT NULL,
  region        VARCHAR(20) NOT NULL,
  PRIMARY KEY (warehouseCode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE sku_stocks (
  warehouseCode CHAR(6) NOT NULL,
  sku           CHAR(16) NOT NULL,
  onHand        INT NOT NULL,
  reservedQty   INT NOT NULL,
  PRIMARY KEY (warehouseCode, sku)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE carriers (
  carrierCode CHAR(6) NOT NULL,
  carrierName VARCHAR(30) NOT NULL,
  PRIMARY KEY (carrierCode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE orders (
  id            BIGINT NOT NULL AUTO_INCREMENT,
  orderNo       CHAR(20) NOT NULL,
  memberId      BIGINT NOT NULL,
  memberLevelCode CHAR(4) NOT NULL,        -- 下单时的等级快照
  channelCode   CHAR(4) NOT NULL,          -- 渠道：本库没有渠道主数据
  couponCode    CHAR(10) NULL,             -- 稀疏可选引用
  placedAt      DATETIME NOT NULL,
  totalAmount   DECIMAL(12,2) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uk_orders_no (orderNo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE order_items (
  orderNo   CHAR(20) NOT NULL,             -- 业务键：orders.orderNo 是 UNIQUE 而非主键
  lineNo    INT NOT NULL,
  sku       CHAR(16) NOT NULL,
  quantity  INT NOT NULL,
  unitPrice DECIMAL(10,2) NOT NULL,
  PRIMARY KEY (orderNo, lineNo)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE shipments (
  shipmentId    CHAR(36) NOT NULL,
  orderId       BIGINT NOT NULL,
  warehouseCode CHAR(6) NOT NULL,
  carrierCode   CHAR(6) NOT NULL,
  shippedAt     DATETIME NOT NULL,
  PRIMARY KEY (shipmentId)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE return_reasons (
  reasonCode CHAR(4) NOT NULL,
  reasonName VARCHAR(30) NOT NULL,
  refundable TINYINT NOT NULL,
  PRIMARY KEY (reasonCode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE returns (
  returnId      CHAR(36) NOT NULL,
  orderId       BIGINT NOT NULL,
  sku           CHAR(16) NOT NULL,
  reasonCode    CHAR(4) NOT NULL,
  refundOperatorId CHAR(10) NOT NULL,      -- 客服工号：本库没有员工表，且含孤儿
  batch_id      BIGINT NULL,               -- 指向外部批次系统（本库无批次表）；取值与 members.id 巧合重叠
  returnedAt    DATETIME NOT NULL,
  PRIMARY KEY (returnId)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE payments (
  paymentId   CHAR(36) NOT NULL,
  orderId     BIGINT NOT NULL,
  methodCode  CHAR(4) NOT NULL,            -- 支付方式：本库没有主数据
  declineCode CHAR(4) NULL,                -- 值域与 return_reasons.reasonCode 巧合重叠
  amount      DECIMAL(12,2) NOT NULL,
  paidAt      DATETIME NULL,
  PRIMARY KEY (paymentId)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE coupons (
  couponCode CHAR(10) NOT NULL,
  couponName VARCHAR(30) NOT NULL,
  discount   DECIMAL(6,2) NOT NULL,
  PRIMARY KEY (couponCode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE coupon_redemptions (
  couponCode CHAR(10) NOT NULL,
  memberId   BIGINT NOT NULL,
  issuedAt   DATETIME NOT NULL,
  usedAt     DATETIME NULL,
  channelCode CHAR(4) NOT NULL,             -- 领取渠道：无主数据
  PRIMARY KEY (couponCode, memberId, issuedAt)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE audit_events (
  eventId     CHAR(36) NOT NULL,
  member_id   BIGINT NOT NULL,             -- 操作人（空表：没有一条事件）
  operator_dept_id BIGINT NULL,            -- 部门维度：本库没有部门表
  action      VARCHAR(20) NOT NULL,
  occurredAt  DATETIME NOT NULL,
  PRIMARY KEY (eventId)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE LegacyCustomerRef (
  Id       INT NOT NULL AUTO_INCREMENT,
  CustCode CHAR(8) NOT NULL,               -- 旧系统客户编码：members.memberNo 是 UNIQUE
  LegacyCode VARCHAR(10) NULL,
  PRIMARY KEY (Id),
  UNIQUE KEY uk_legacy_cust (CustCode)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
