-- 诊所（社区医疗）领域 SQLite 数据库 schema + seed（批次 3a 脏数据集）
-- 生成物为真实建库输入：采集脚本按此文件建库后，用 sqlite 内省（PRAGMA）采集
-- schema-snapshot.json、用真实探针（经产品 SqliteAdapter 的受控只读查询）采集
-- profile-recording.json。数据库文件不进仓库；schema+seed 是唯一真相（可重建、可回放）。
--
-- 脏数据设计目标（方案 §3 3a：触发 0.95–1.00 区间的真实区分度）：
--   空值率阶梯      homeDeptId 15% / lab_results.visitNo 15% / visits.deptId 40%（0% 对照：doctors.deptId 等）
--   孤儿键          referrals.targetDeptId 1/20 孤儿（matchRate 恰为 0.95 的判定边界）
--                   lab_results.operatorId 全量孤儿（指向库外检验员系统）
--   重复键          visit_mirrors.visitNo 源侧重复（目标侧键唯一性不受影响）
--   小样本表        appointment_slots 4 行、import_batches 3 行（< minSampleRows=5，作为引用目标）
--   复合键          doctor_schedule 复合主键 (doctorId, weekday)；schedule_exceptions 为其子表
--   值域巧合陷阱    referrals.batchId / import_batches.batchId / prescriptions.courseNo 与
--                   visits.visitId 数值重叠；audit_events.patient_id 同列生成到 patients 两个声明键

CREATE TABLE departments (
  deptId      TEXT PRIMARY KEY,          -- D01..D05
  deptName    TEXT NOT NULL,
  floor       INTEGER
);

CREATE TABLE doctors (
  doctorId    TEXT PRIMARY KEY,          -- DOC-01..DOC-08
  doctorName  TEXT NOT NULL,
  deptId      TEXT NOT NULL,             -- → departments.deptId（必选，干净对照）
  title       TEXT
);

CREATE TABLE patients (
  patientId   TEXT PRIMARY KEY,          -- P001..P040
  patientNo   TEXT NOT NULL UNIQUE,      -- 业务键 MRN-2026-001..（UNIQUE 非主键目标）
  patientName TEXT NOT NULL,
  birthDate   TEXT,
  homeDeptId  TEXT                       -- 15% 空值：稀疏可选阶梯中档 → departments.deptId
);

CREATE TABLE visits (
  visitId     INTEGER PRIMARY KEY AUTOINCREMENT,
  patientId   TEXT NOT NULL,             -- → patients.patientId（必选，干净）
  doctorId    TEXT NOT NULL,             -- → doctors.doctorId（必选，干净）
  slotId      TEXT NOT NULL,             -- → appointment_slots.slotId（目标 4 行：小样本表）
  visitNo     TEXT NOT NULL UNIQUE,      -- 业务键 V-2026-0001..
  visitDate   TEXT NOT NULL,
  deptId      TEXT                       -- 40% 空值：稀疏可选阶梯高档（分诊未登记）
);

CREATE TABLE prescriptions (
  prescriptionId TEXT PRIMARY KEY,       -- RX-00001..
  visitNo     TEXT NOT NULL,             -- → visits.visitNo（UNIQUE 业务键，非主键目标）
  drugCode    TEXT NOT NULL,             -- → drugs.drugCode（必选，干净）
  courseNo    INTEGER NOT NULL,          -- 疗程号：值域巧合陷阱（1..12 与 visitId 1..40 重叠）
  dosage      TEXT
);

CREATE TABLE drugs (
  drugCode    TEXT PRIMARY KEY,          -- DRG-001..DRG-012
  drugName    TEXT NOT NULL,
  atcCode     TEXT NOT NULL UNIQUE       -- 库外 ATC 字典（引擎对 UNIQUE 列豁免缺失维度，记已知边界）
);

CREATE TABLE lab_results (
  resultId    TEXT PRIMARY KEY,          -- LR-00001..
  visitNo     TEXT,                      -- 15% 空值：稀疏可选 → visits.visitNo
  panelCode   TEXT,                      -- ~40% 空值：库外检验字典（缺失维度）
  resultValue TEXT,
  operatorId  TEXT                       -- 全量孤儿：指向库外检验员系统（缺失维度）
);

CREATE TABLE appointment_slots (
  slotId      TEXT PRIMARY KEY,          -- SLOT-01..SLOT-04（小样本表 1：4 行 < minSampleRows=5）
  deptId      TEXT NOT NULL,             -- → departments.deptId
  weekday     INTEGER NOT NULL
);

CREATE TABLE doctor_schedule (
  doctorId    TEXT NOT NULL,             -- 复合主键成员 → doctors.doctorId
  weekday     INTEGER NOT NULL,
  roomNo      TEXT,                      -- 诊室号：诊室主数据缺失（缺失维度）
  PRIMARY KEY (doctorId, weekday)
);

CREATE TABLE schedule_exceptions (
  exceptionId TEXT PRIMARY KEY,          -- SE-001..
  doctorId    TEXT NOT NULL,             -- 复合键子表：列组覆盖 doctor_schedule 复合主键
  weekday     INTEGER NOT NULL,
  effectiveFrom TEXT NOT NULL
);

CREATE TABLE referrals (
  referralId     TEXT PRIMARY KEY,       -- RF-001..RF-020
  patientId      TEXT NOT NULL,          -- → patients.patientId
  deptId        TEXT NOT NULL,             -- 19 行有效 + 1 行孤儿 D06：matchRate 恰为 0.95（判定边界）× 目标 5 行小样本
  batchId        INTEGER NOT NULL,       -- 值域巧合陷阱：业务指向库外批次系统，取值 1..3 与 import_batches 重合
  duplicateOfNo  TEXT                    -- 低频同值域列（2/20 填 visits.visitNo 的值）：缺失维度观察区
);

CREATE TABLE visit_mirrors (              -- 重复键表：源侧 visitNo 有重复（补录产生）
  mirrorId    TEXT PRIMARY KEY,
  visitNo     TEXT NOT NULL,             -- 与 visits.visitNo 同名同值域；源侧重复不破坏判定
  note        TEXT
);

CREATE TABLE import_batches (             -- 小样本表 2：3 行
  batchId     INTEGER PRIMARY KEY,       -- 1..3
  importedAt  TEXT NOT NULL,
  operatorId  TEXT                       -- 指向库外操作员（缺失维度）
);

CREATE TABLE audit_events (               -- 空表（0 行）：任何出自它的关系只能 unverified
  eventId     TEXT PRIMARY KEY,
  patient_id  TEXT NOT NULL,             -- snake_case：命名令牌会同时生成到 patients 的两个声明键
  action      TEXT NOT NULL
);
