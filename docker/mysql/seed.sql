-- boss-agent 演示零售库（合成数据，非真实业务数据）
-- 场景：AI 数据库问答演示——品类销量、客户消费、订单趋势等问句可直接查询。
CREATE DATABASE IF NOT EXISTS retail;
USE retail;
SET NAMES utf8mb4;

CREATE TABLE categories (
  id INT PRIMARY KEY,
  name VARCHAR(64) NOT NULL
);

CREATE TABLE products (
  id INT PRIMARY KEY,
  sku VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(128) NOT NULL,
  category_id INT NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  created_at DATE NOT NULL
);

CREATE TABLE customers (
  id INT PRIMARY KEY,
  name VARCHAR(64) NOT NULL,
  city VARCHAR(32) NOT NULL,
  member_level VARCHAR(16) NOT NULL,
  registered_at DATE NOT NULL
);

CREATE TABLE orders (
  id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  order_date DATE NOT NULL,
  status VARCHAR(16) NOT NULL,
  total_amount DECIMAL(10,2) NOT NULL
);

CREATE TABLE order_items (
  id INT PRIMARY KEY,
  order_id INT NOT NULL,
  product_id INT NOT NULL,
  quantity INT NOT NULL,
  unit_price DECIMAL(10,2) NOT NULL
);

INSERT INTO categories VALUES
  (1,'饮料'),(2,'零食'),(3,'个护'),(4,'家居'),(5,'数码配件');

INSERT INTO products VALUES
  (1,'SKU-1001','气泡水 500ml',1,5.50,480,'2026-01-05'),
  (2,'SKU-1002','冷萃咖啡液',1,19.90,120,'2026-01-12'),
  (3,'SKU-2001','海苔卷 40g',2,8.80,300,'2026-02-03'),
  (4,'SKU-2002','坚果混合装',2,32.00,85,'2026-02-18'),
  (5,'SKU-3001','氨基酸洗发水',3,45.00,60,'2026-03-01'),
  (6,'SKU-4001','懒人抹布',4,12.90,240,'2026-03-15'),
  (7,'SKU-5001','65W 氮化镓充电器',5,99.00,150,'2026-04-02'),
  (8,'SKU-5002','磁吸手机支架',5,29.90,0,'2026-04-20');

INSERT INTO customers VALUES
  (1,'王小明','上海','gold','2025-03-10'),
  (2,'李婷','北京','silver','2025-05-22'),
  (3,'张伟','广州','bronze','2025-08-01'),
  (4,'赵敏','上海','gold','2025-09-15'),
  (5,'陈静','杭州','silver','2026-01-08');

INSERT INTO orders VALUES
  (101,1,'2026-09-03','paid',61.80),
  (102,1,'2026-09-18','paid',198.00),
  (103,2,'2026-10-02','paid',76.00),
  (104,3,'2026-10-11','shipped',55.20),
  (105,4,'2026-10-19','paid',93.90),
  (106,4,'2026-11-05','paid',137.70),
  (107,5,'2026-11-12','pending',45.10),
  (108,2,'2026-11-20','paid',12.90);

INSERT INTO order_items VALUES
  (1,101,1,4,5.50),(2,101,2,2,19.90),
  (3,102,7,2,99.00),
  (4,103,3,5,8.80),(5,103,4,1,32.00),
  (6,104,6,3,12.90),(7,104,1,3,5.50),
  (8,105,8,1,29.90),(9,105,4,2,32.00),
  (10,106,7,1,99.00),(11,106,5,3,12.90),
  (12,107,1,5,5.50),(13,107,3,2,8.80),
  (14,108,6,1,12.90);

-- The demo connector only needs read access.
REVOKE ALL PRIVILEGES ON retail.* FROM 'demo'@'%';
GRANT SELECT ON retail.* TO 'demo'@'%';
