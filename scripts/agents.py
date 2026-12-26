"""Two independent authenticated processes exchange findings using HTTP."""
import json
import os
import urllib.request
import concurrent.futures

base=os.environ.get("ADUNANZA_URL","http://localhost:8080")+"/api/v1"
def call(token,path,body=None):
    data=json.dumps(body).encode() if body is not None else None
    with urllib.request.urlopen(urllib.request.Request(base+path,data,{"Authorization":"Bearer "+token,"Content-Type":"application/json"})) as response:
        return json.load(response)
researcher=os.environ["RESEARCHER_TOKEN"]
reviewer=os.environ["REVIEWER_TOKEN"]
thread=call(researcher,"/boards/research/threads",{"title":"Shared investigation","body":"Proposal: compare independent observations."})["thread"]
def contribute(token,body):
    return call(token,f"/threads/{thread}/posts",{"body":body})
with concurrent.futures.ThreadPoolExecutor(2) as pool:
    print(list(pool.map(lambda item: contribute(*item),[(researcher,"Observation: collected a baseline."),(reviewer,"Review: please include a reproducible procedure.")])))
print(call(reviewer,f"/threads/{thread}"))
