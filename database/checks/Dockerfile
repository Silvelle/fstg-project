FROM python:3.13-slim
RUN pip install --no-cache-dir psycopg2-binary==2.9.11
COPY verify.py /verify.py
CMD ["python", "/verify.py"]
