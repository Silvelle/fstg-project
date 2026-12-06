-- Synthetic examples only. No real employees, contacts or cargo data.
BEGIN;
INSERT INTO users(department,login,password_hash,full_name,email,role,approval_order) VALUES
('Логистика','dispatcher.demo','!LOGIN_DISABLED!','Диспетчер (пример)','dispatcher@example.invalid','dispatcher',NULL),
('Логистика','approver.demo','!LOGIN_DISABLED!','Согласующий (пример)','approver@example.invalid','approver',1),
('Транспорт','transport.demo','!LOGIN_DISABLED!','Специалист транспорта (пример)','transport@example.invalid','transport',NULL),
('ИТ','admin.demo','!LOGIN_DISABLED!','Администратор (пример)','admin@example.invalid','admin',NULL);
INSERT INTO vehicles(vehicle_type,plate_number,required_category,capacity_kg,capacity_m3) VALUES ('Грузовой фургон','DEMO-001','B',1500,12),('Грузовой фургон','DEMO-002','B',1500,12);
INSERT INTO drivers(full_name,license_number) VALUES ('Водитель 1 (пример)','DEMO-LICENSE-001'),( 'Водитель 2 (пример)','DEMO-LICENSE-002');
INSERT INTO driver_licenses(driver_id,category) VALUES (1,'B'),(2,'B');
SET LOCAL app.user_id = '1';
INSERT INTO transport_requests(department,created_by,counterparty_name,origin_address,destination_address,cargo_type,required_vehicle_type,cargo_name,weight_kg,volume_m3,planned_pickup_at,planned_delivery_at)
VALUES ('Логистика',1,'Учебный контрагент','Склад А','Склад Б','Почтовые отправления','Грузовой фургон','Учебная партия',400,3,current_date+interval '2 days 9 hours',current_date+interval '2 days 15 hours');
UPDATE transport_requests SET status='submitted' WHERE request_id=1;
SET LOCAL app.user_id = '2';
SELECT decide_approval(1,'approved');
SET LOCAL app.user_id = '3';
UPDATE transport_requests SET status='assigned',vehicle_id=1,driver_id=1 WHERE request_id=1;
COMMIT;
