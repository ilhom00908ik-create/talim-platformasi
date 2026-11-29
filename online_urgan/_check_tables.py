import sqlite3
c = sqlite3.connect('db.sqlite3')
rows = [r[0] for r in c.execute(
    "select name from sqlite_master where type='table' order by name")]
print('\n'.join(rows))
