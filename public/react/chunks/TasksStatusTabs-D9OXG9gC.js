import{r as i,j as t}from"./vendor-DdgGs7Sa.js";import{l as e}from"./app-DYCEQstd.js";import{u as m}from"./TabInd-C_s3CnuQ.js";const p=[["all","statusTabAll","All"],["pending","statusTabPending","Pending"],["upcoming","statusTabUpcoming","Upcoming - This month"],["upcomingLater","statusTabUpcomingLater","Upcoming","Due next month or later"],["completed","statusTabCompleted","Completed"],["reasonmissing","statusTabReason","⚠ Reason missing","Delegation tasks finished after their due date with no reason given yet"]];function T(){const[n,o]=i.useState(null),s=m();i.useEffect(()=>(e("tasksStatusSetReact",o),()=>e("tasksStatusSetReact",null)),[]);const r=n?n.active:"pending";return t.jsxs(t.Fragment,{children:[`
      `,t.jsxs("div",{className:"tab-group"+s.cls,ref:s.ref,children:[s.ind,p.map(([a,c,l,u])=>[`
        `,t.jsx("div",{className:"tab"+(r===a?" active":""),id:c,title:u,onClick:()=>e("filterTaskStatus",a),children:l},a)]),`
      `]}),`
    `]})}export{T as default};
