"""Run on a freshly seeded disposable database."""
import os
import psycopg2

conn=psycopg2.connect(os.environ['FZTG_TEST_DSN'])
conn.autocommit=False
cur=conn.cursor()
checks=[]
def ok(name,sql,expected=None):
    cur.execute(sql)
    value=cur.fetchone()[0] if cur.description else None
    if expected is not None:
        assert value==expected,(name,value,expected)
    checks.append({'check':name,'result':'PASS'})
def rejects(name,sql,contains=None):
    cur.execute('SAVEPOINT negative_test')
    try:
        cur.execute(sql)
    except psycopg2.Error as e:
        if contains: assert contains.lower() in str(e).lower(),(name,str(e))
        cur.execute('ROLLBACK TO SAVEPOINT negative_test')
        checks.append({'check':name,'result':'PASS'})
    else:
        raise AssertionError('Unexpectedly accepted: '+name)

ok('Exactly 9 normalized tables',"SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'",9)
ok('12 foreign keys',"SELECT count(*) FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace",12)
ok('Assigned demo request',"SELECT status FROM transport_requests WHERE request_id=1",'assigned')
ok('Registration number format',"SELECT registration_number ~ '^ЗТГ-[0-9]{4}-[0-9]{6}$' FROM transport_requests WHERE request_id=1",True)
ok('Approval snapshot',"SELECT count(*) FROM approval_steps WHERE request_id=1 AND decision='approved'",1)
ok('Email + in-app notifications',"SELECT count(*) FROM notifications WHERE request_id=1",6)
ok('No category array in drivers',"SELECT count(*) FROM information_schema.columns WHERE table_name='drivers' AND column_name='license_categories'",0)
rejects('No duplicate driver-category pair',"INSERT INTO driver_licenses VALUES(1,'B')",'unique')
rejects('No category without driver',"INSERT INTO driver_licenses VALUES(999999,'B')",'foreign key')
cur.execute("INSERT INTO driver_licenses VALUES(1,'C')")
ok('Multiple categories as separate rows',"SELECT count(*) FROM driver_licenses WHERE driver_id=1",2)
cur.execute("SET LOCAL app.user_id='3'")
rejects('No reverse status transition',"UPDATE transport_requests SET status='approved' WHERE request_id=1",'Illegal status')
rejects('Locked approved cargo details',"UPDATE transport_requests SET weight_kg=450 WHERE request_id=1",'locked')
rejects('History cannot be edited',"UPDATE request_history SET changed_at=now() WHERE request_id=1",'immutable')
rejects('History cannot be deleted',"DELETE FROM request_history WHERE request_id=1",'immutable')
rejects('History cannot be truncated',"TRUNCATE request_history",'immutable')
rejects('Duplicate vehicle plate',"INSERT INTO vehicles(vehicle_type,plate_number,required_category,capacity_kg,capacity_m3) VALUES('Грузовой фургон','DEMO-001','B',100,1)",'unique')
cur.execute("SET LOCAL app.user_id='1'")
cur.execute("INSERT INTO transport_requests(department,created_by) VALUES('Логистика',1) RETURNING request_id")
draft=cur.fetchone()[0]
rejects('Incomplete draft cannot be submitted',f"UPDATE transport_requests SET status='submitted' WHERE request_id={draft}",'mandatory')
cur.execute(f"UPDATE transport_requests SET counterparty_name='Учебный контрагент',origin_address='Склад А',destination_address='Склад Б',cargo_type='Почтовые отправления',required_vehicle_type='Грузовой фургон',cargo_name='Партия 2',weight_kg=100,volume_m3=1,planned_pickup_at=current_date+interval '2 days 9 hours',planned_delivery_at=current_date+interval '2 days 15 hours' WHERE request_id={draft}")
rejects('No date beyond 90 days',f"UPDATE transport_requests SET planned_pickup_at=now()+interval '100 days',planned_delivery_at=now()+interval '101 days',status='submitted' WHERE request_id={draft}",'90 calendar')
rejects('Vehicle type capacity',f"UPDATE transport_requests SET weight_kg=2000,status='submitted' WHERE request_id={draft}",'capacity')
cur.execute(f"UPDATE transport_requests SET status='submitted' WHERE request_id={draft}")
cur.execute("SET LOCAL app.user_id='2'")
cur.execute('SELECT approval_id FROM approval_steps WHERE request_id=%s AND cycle_no=1',(draft,))
aid=cur.fetchone()[0]
rejects('Rejection requires reason',f"SELECT decide_approval({aid},'rejected')",'check constraint')
cur.execute('SELECT decide_approval(%s,\'rework\',\'Уточнить данные груза\')',(aid,))
cur.execute("SET LOCAL app.user_id='1'")
cur.execute('UPDATE transport_requests SET status=\'submitted\' WHERE request_id=%s',(draft,))
ok('Resubmission preserves previous approval cycle',f'SELECT count(DISTINCT cycle_no) FROM approval_steps WHERE request_id={draft}',2)
cur.execute("SET LOCAL app.user_id='2'")
cur.execute('SELECT approval_id FROM approval_steps WHERE request_id=%s AND cycle_no=2',(draft,))
aid=cur.fetchone()[0]
cur.execute('SELECT decide_approval(%s,\'approved\')',(aid,))
cur.execute("SET LOCAL app.user_id='3'")
base=f"UPDATE transport_requests SET status='assigned',vehicle_id={{v}},driver_id={{d}} WHERE request_id={draft}"
rejects('Concurrent-safe vehicle overlap',base.format(v=1,d=2),'no_vehicle_overlap')
rejects('Concurrent-safe driver overlap',base.format(v=2,d=1),'no_driver_overlap')
cur.execute("UPDATE driver_licenses SET category='C' WHERE driver_id=2")
rejects('Driver license compatibility',base.format(v=2,d=2),'category')
cur.execute("UPDATE driver_licenses SET category='B' WHERE driver_id=2")
cur.execute("UPDATE transport_requests SET status='in_transit',actual_pickup_at=planned_pickup_at WHERE request_id=1")
cur.execute("UPDATE transport_requests SET status='delivered',actual_delivery_at=planned_delivery_at WHERE request_id=1")
rejects('Closure requires delivery document',"UPDATE transport_requests SET status='closed' WHERE request_id=1",'proof')
rejects('Delivery proof disallows PNG',"INSERT INTO documents(request_id,uploaded_by,kind,file_name,mime_type,file_data) VALUES(1,3,'delivery_proof','x.png','image/png',decode('01','hex'))",'check constraint')
rejects('10 MiB document limit',"INSERT INTO documents(request_id,uploaded_by,kind,file_name,mime_type,file_data) VALUES(1,3,'accompanying','x.pdf','application/pdf',decode(repeat('00',10485761),'hex'))",'check constraint')
cur.execute("INSERT INTO documents(request_id,uploaded_by,kind,file_name,mime_type,file_data) VALUES(1,3,'delivery_proof','synthetic-test.pdf','application/pdf',convert_to('%PDF-test-only','UTF8'))")
cur.execute("UPDATE transport_requests SET status='closed' WHERE request_id=1")
ok('Closure releases resources',"SELECT status='closed' FROM transport_requests WHERE request_id=1",True)
rejects('Closed request is immutable',"UPDATE transport_requests SET special_conditions='x' WHERE request_id=1",'read-only')
rejects('Closed document is immutable',"DELETE FROM documents WHERE request_id=1",'read-only')
cur.execute(base.format(v=1,d=1))
checks.append({'check':'Freed resources may be assigned again','result':'PASS'})
conn.rollback() # verification never changes the delivered demo database
conn.close()
for check in checks:
    print("PASS", check["check"])
print(f'{len(checks)} / {len(checks)} checks passed')
